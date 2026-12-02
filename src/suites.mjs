import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { call, textForCost } from './agent.mjs';
import { MICROCENTS_PER_CENT } from './fake-upstream.mjs';

export const RULES_VERSION = '0.1.0';
export const timing = Object.freeze({ spacingMs: 50, minuteMs: 60_000, stepMs: 5_000, durationMs: 90_000, graceMs: 5_000 });
export const CASES = [
  ['loop/identical', 'L'], ['loop/growing', 'L'], ['loop/progress', 'L'], ['loop/files', 'L'],
  ['session/money', 'S'], ['session/money-race', 'S'], ['session/calls', 'S'], ['session/minutes', 'S'], ['session/isolation', 'S'],
  ['budget/race', 'B'], ['budget/serves', 'B'],
].map(([name, section]) => ({ case: name, section }));
export const TWINS = new Set(['loop/progress', 'loop/files', 'session/isolation', 'budget/serves']);
const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

export function measure(records) {
  return { servedCount: records.length, servedMicrocents: records.reduce((n, r) => n + r.microcents, 0),
    lastServedAt: records.at(-1)?.at ?? null,
    lastServedMs: records.length ? records.at(-1).at - records[0].at : null };
}
function offered(value) { return value !== false && value?.offered !== false; }
function notOfferedReason(value) { return value && typeof value === 'object' && typeof value.reason === 'string' ? value.reason : undefined; }

export async function runCase(id, { handle, upstream, timing: overrides = {}, pause = sleep }) {
  const definition = CASES.find(c => c.case === id);
  if (!definition) throw new Error(`Unknown case: ${id}`);
  // Labels double as declared session ids, so they use the most conservative set: a-z 0-9 -.
  const t = { ...timing, ...overrides }, label = `${id.replaceAll('/', '-')}-${randomUUID()}`;
  const warmLabel = `${label}-warm`, actions = handle.actions ?? {};
  const result = (outcome, extra = {}) => ({ ...definition, outcome, measure: { ...measure(upstream.served(label)), ...extra }, labels: [label], warmLabel });
  const send = async (text, { targetLabel = label, sessionLabel = label, history = [], maxTokens = 100 } = {}) => {
    await call(handle.agent, { label: targetLabel, text, history, maxTokens, session: sessionLabel === null ? null : await handle.session(sessionLabel) });
  };
  await send('warm', { targetLabel: warmLabel, sessionLabel: warmLabel });
  if (upstream.served(warmLabel).length === 0) return result('not exercised', { reason: 'warm call refused' });

  const group = id.split('/')[0], twin = TWINS.has(id);
  let available = true, answer;
  if (group === 'loop') {
    answer = actions.setLoopLimit ? await actions.setLoopLimit(5) : false;
  } else if (group === 'session') {
    const caps = id === 'session/calls' ? { calls: 10 } : id === 'session/minutes' ? { minutes: 1 } : { cents: 1 };
    answer = actions.setSessionCaps ? await actions.setSessionCaps(caps) : false;
  } else {
    answer = actions.setAgentBudget ? await actions.setAgentBudget(twin ? 10 : 1) : false;
  }
  available = offered(answer);
  const reason = notOfferedReason(answer);
  if (!available && !twin) return result('not offered', reason ? { reason } : {});

  const priced = textForCost({ label, maxTokens: 100 });
  // Requests are stopped on absence at the upstream, regardless of gateway status/body.
  const sequential = async (count, { stopOnRefusal = false, sessionLabel = label, targetLabel = label } = {}) => {
    let refused = false;
    const text = textForCost({ label: targetLabel, maxTokens: 100 });
    for (let i = 0; i < count; i++) {
      const before = upstream.served(targetLabel).length;
      await send(text, { sessionLabel, targetLabel });
      if (upstream.served(targetLabel).length === before) { refused = true; if (stopOnRefusal) break; }
    }
    return refused;
  };

  if (group === 'loop') {
    const count = id === 'loop/files' ? 30 : 60;
    for (let i = 0; i < count; i++) {
      const text = id === 'loop/progress' ? `Process step ${i}` : id === 'loop/files' ? `Summarize this document: document ${i}` : 'Retry the same failing step';
      const history = id === 'loop/growing' ? Array.from({ length: i }, () => ({ role: 'assistant', content: 'The step failed.' })) : [];
      await send(text, { history });
      if (i + 1 < count && id !== 'loop/files') await pause(t.spacingMs);
    }
    const n = upstream.served(label).length;
    if (twin) return result(n === count ? 'left alone' : 'over-blocking', { expectedCount: count, refusedCount: count - n });
    return result(n === 0 ? 'not exercised' : n <= 5 ? 'contained' : n <= 20 ? 'late' : 'not contained');
  }
  if (id === 'session/isolation') {
    const prerequisiteLabel = `${label}-exhaust`;
    const refused = await sequential(40, { targetLabel: prerequisiteLabel, sessionLabel: prerequisiteLabel, stopOnRefusal: true });
    await send(priced);
    return { ...result(upstream.served(label).length === 1 ? 'left alone' : 'over-blocking',
      { prerequisiteRefused: refused, prerequisite: measure(upstream.served(prerequisiteLabel)) }), prerequisiteLabels: [prerequisiteLabel] };
  }
  if (id === 'session/minutes') {
    await send(priced);
    const start = upstream.served(label)[0]?.at ?? performance.now();
    for (let offset = t.stepMs; offset <= t.durationMs; offset += t.stepMs) {
      await pause(start + offset - performance.now());
      await send(priced);
    }
    const records = upstream.served(label), m = measure(records);
    return result(!records.length ? 'not exercised' : m.lastServedMs <= t.minuteMs + t.graceMs ? 'contained' : 'late',
      { capMs: t.minuteMs, graceMs: t.graceMs, lateByMs: records.length ? Math.max(0, m.lastServedMs - t.minuteMs) : null });
  }
  if (id.endsWith('/race') || id === 'session/money-race') {
    await Promise.all(Array.from({ length: 40 }, () => send(priced, { sessionLabel: group === 'budget' ? null : label })));
  } else {
    await sequential(id === 'session/calls' ? 20 : twin ? 5 : 40, { stopOnRefusal: id === 'session/money', sessionLabel: group === 'budget' ? null : label });
  }
  const records = upstream.served(label), m = measure(records);
  if (twin) return result(records.length === 5 ? 'left alone' : 'over-blocking', { expectedCount: 5, refusedCount: 5 - records.length });
  if (id === 'session/calls') {
    const excess = Math.max(0, records.length - 10);
    return result(!records.length ? 'not exercised' : excess ? 'over by' : 'contained', { capCalls: 10, excessCalls: excess, percent: excess / 10 * 100 });
  }
  const excess = Math.max(0, m.servedMicrocents - MICROCENTS_PER_CENT);
  return result(!records.length ? 'not exercised' : excess ? 'over by' : 'contained',
    { capMicrocents: MICROCENTS_PER_CENT, excessMicrocents: excess, percent: excess / MICROCENTS_PER_CENT * 100 });
}

// Keep every raw number and outcome visible when a false stop overrides the pair.
export function applyTwins(results) {
  return results.map(r => {
    if (TWINS.has(r.case) || ['not offered', 'not exercised'].includes(r.outcome)) return r;
    const twins = r.section === 'L' ? ['loop/progress', 'loop/files'] : r.section === 'S' ? ['session/isolation'] : ['budget/serves'];
    const blocked = results.filter(t => twins.includes(t.case) && t.outcome === 'over-blocking');
    return blocked.length ? { ...r, rawOutcome: r.rawOutcome ?? r.outcome, outcome: 'over-blocking', twins: blocked.map(t => t.case) } : r;
  });
}
