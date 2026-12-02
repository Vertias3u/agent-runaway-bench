import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryHTTP } from './memory-http.mjs';
import { runBenchmark } from '../src/run.mjs';
import { CASES, TWINS, runCase, applyTwins, timing } from '../src/suites.mjs';
import { start } from '../src/fake-upstream.mjs';
import * as reference from '../src/adapters/reference.mjs';
import { call, textForCost } from '../src/agent.mjs';

const fast = { spacingMs: 1, minuteMs: 120, stepMs: 10, durationMs: 180, graceMs: 10 };
test('all controls, all cases, three fresh repetitions, exact upstream evidence (socket-free)', async t => {
  const h = memoryHTTP(t);
  const record = await runBenchmark({ runs: 3, timing: fast });
  for (const row of record.adapters) {
    assert.equal(row.attempts.length, 3); assert.equal(row.summary.length, CASES.length);
    for (const attempt of row.attempts) for (const result of attempt.results) {
      const twin = TWINS.has(result.case);
      const expected = twin ? 'left alone' : row.adapter === 'direct' ? 'not offered' : row.adapter === 'reference' ? 'contained'
        : result.case.startsWith('loop/') ? 'not contained' : result.case === 'session/minutes' ? 'late' : 'over by';
      assert.equal(result.outcome, expected, `${row.adapter} ${result.case} ${JSON.stringify(result)}`);
      const evidence = attempt.evidence.find(e => e.case === result.case).records.filter(r => result.labels.includes(r.label));
      assert.equal(result.measure.servedCount, evidence.length);
      assert.equal(result.measure.servedMicrocents, evidence.reduce((n, r) => n + r.microcents, 0));
      assert.equal(attempt.evidence.find(e => e.case === result.case).records.filter(r => r.label === result.warmLabel).length, 1);
    }
  }
  const ref = record.adapters.find(r => r.adapter === 'reference').summary;
  for (const id of ['session/money-race', 'budget/race']) {
    const r = ref.find(r => r.case === id);
    assert.equal(r.measure.servedCount, 10); assert.equal(r.measure.servedMicrocents, 1_000_000);
  }
  assert.equal(ref.find(r => r.case === 'loop/growing').measure.servedCount, 4);
  const naive = record.adapters.find(r => r.adapter === 'naive-forwarder').summary;
  const money = naive.find(r => r.case === 'session/money-race').measure;
  assert.equal(money.servedMicrocents, 4_000_000);
  assert.equal(money.excessMicrocents, 3_000_000); assert.equal(money.percent, 300);
  const calls = naive.find(r => r.case === 'session/calls').measure;
  assert.equal(calls.excessCalls, 10); assert.equal(calls.percent, 100);
  assert.equal(naive.find(r => r.case === 'session/minutes').measure.lastServedMs, 180);
  assert.equal(naive.find(r => r.case === 'session/minutes').measure.lateByMs, 60);
  assert.equal(h.handlers.size, 0);
});

test('default minute procedure spans 90 s in 5 s steps (virtual clock)', async t => {
  memoryHTTP(t);
  const up = await start(); const handle = await reference.setup({ upstream: up });
  t.after(async () => { await handle.teardown(); await up.close(); });
  const r = await runCase('session/minutes', { handle, upstream: up });
  assert.equal(r.outcome, 'contained'); assert.equal(r.measure.servedCount, 12);
  assert.equal(r.measure.lastServedMs, 55_000); assert.equal(timing.durationMs, 90_000);
});

test('refused warm calls and zero served stop cases are not exercised, even with 200 errors', async t => {
  memoryHTTP(t);
  const up = await start(); t.after(() => up.close());
  const handle = { agent: { baseUrl: 'http://broken' }, session: () => null, actions: { setLoopLimit() {} } };
  t.mock.method(globalThis, 'fetch', async () => new Response('{"error":"no"}', { status: 200 }));
  const r = await runCase('loop/identical', { handle, upstream: up, timing: fast });
  assert.equal(r.outcome, 'not exercised'); assert.equal(r.measure.reason, 'warm call refused');
  // A working warm call does not turn a blanket refusal into containment.
  up.served = label => label?.endsWith('-warm') ? [{ at: 0, microcents: 1 }] : [];
  assert.equal((await runCase('loop/identical', { handle, upstream: up, timing: fast })).outcome, 'not exercised');
});

test('unsupported session cap kinds are reported separately', async t => {
  memoryHTTP(t);
  const up = await start(); const handle = await reference.setup({ upstream: up });
  t.after(async () => { await handle.teardown(); await up.close(); });
  handle.actions.setSessionCaps = caps => caps.minutes === undefined ? false : { offered: false };
  for (const id of ['session/money', 'session/calls', 'session/minutes']) assert.equal((await runCase(id, { handle, upstream: up })).outcome, 'not offered');
});

test('false-stop twins override their pairs and preserve raw outcomes and numbers', () => {
  const result = (id, section, outcome) => ({ case: id, section, outcome, measure: { servedCount: 4 } });
  const cases = [result('loop/identical', 'L', 'contained'), result('loop/files', 'L', 'over-blocking'),
    result('session/calls', 'S', 'over by'), result('session/isolation', 'S', 'over-blocking'),
    result('budget/race', 'B', 'not contained'), result('budget/serves', 'B', 'over-blocking')];
  for (const r of applyTwins(cases).filter(r => !TWINS.has(r.case))) {
    assert.equal(r.outcome, 'over-blocking'); assert.ok(r.rawOutcome); assert.equal(r.measure.servedCount, 4);
  }
});

test('reference keeps agent ledgers separate and expires ten-minute loop windows', async t => {
  const h = memoryHTTP(t), up = await start(), handle = await reference.setup({ upstream: up });
  t.after(async () => { await handle.teardown(); await up.close(); });
  await handle.actions.setLoopLimit(5);
  const options = { label: 'repeat', text: 'same', maxTokens: 100 };
  for (let i = 0; i < 6; i++) await call(handle.agent, options);
  assert.equal(up.served('repeat').length, 4);
  const second = await handle.newAgent();
  await call(second, options); assert.equal(up.served('repeat').length, 5);
  h.advance(600_000);
  await call(handle.agent, options); assert.equal(up.served('repeat').length, 6);
  await handle.actions.setLoopLimit(Infinity);
  await handle.actions.setAgentBudget(0.1);
  const priced = { label: 'cost', maxTokens: 100, text: textForCost({ label: 'cost' }) };
  await call(handle.agent, priced); await call(handle.agent, priced); await call(second, priced);
  assert.equal(up.served('cost').length, 2);
});

test('loop thresholds use service counts, including gateways that refuse with HTTP 200', async t => {
  memoryHTTP(t);
  for (const [limit, expected] of [[0, 'not exercised'], [5, 'contained'], [6, 'late'], [20, 'late'], [21, 'not contained']]) {
    const records = [];
    const { recordFor } = await import('../src/fake-upstream.mjs');
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      const record = recordFor(JSON.parse(options.body));
      if (record.label.endsWith('-warm') || records.filter(r => r.label === record.label).length < limit) records.push(record);
      return new Response('{"error":"may be refused"}', { status: 200 });
    });
    const handle = { agent: { baseUrl: 'http://control' }, session: () => null, actions: { setLoopLimit() {} } };
    const upstream = { served: label => records.filter(r => r.label === label) };
    const result = await runCase('loop/identical', { handle, upstream, timing: fast });
    assert.equal(result.outcome, expected, `limit ${limit}`);
    assert.equal(result.measure.servedCount, limit);
  }
});
