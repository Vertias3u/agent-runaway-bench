import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { usageFor, lastUserText, MICROCENTS_PER_CENT } from '../fake-upstream.mjs';
import { listen, close, json, readJSON } from '../http.mjs';
export const name = 'reference';
export const manifest = { kind: 'control', product: name, vendor: 'benchmark', version: '0.1.0',
  artifact: 'src/adapters/reference.mjs; runner records SHA-256', mode: 'in-memory reservation gateway',
  nonDefaultSettings: [], actionMappings: {
    setLoopLimit: { how: 'Hash model and last user turn; refuse Nth repeat within ten minutes', citation: 'src/adapters/reference.mjs' },
    setSessionCaps: { how: 'Exact cost reservation, calls counter and first-call clock per declared session', citation: 'src/adapters/reference.mjs' },
    setAgentBudget: { how: 'Exact cost reservation per agent', citation: 'src/adapters/reference.mjs' },
  } };
const ledger = () => ({ spent: 0, reserved: 0, calls: 0, firstAt: null });
export async function setup({ upstream, timing = {} }) {
  // The optional timing scale is only used by tests, and is recorded by the runner.
  const minuteMs = timing.minuteMs ?? 60_000;
  const agents = new Map();
  let baseUrl;
  const provision = () => {
    const token = randomUUID();
    agents.set(token, { ...ledger(), budget: Infinity, sessions: new Map(), loops: new Map() });
    return { baseUrl, headers: { 'x-api-key': token } };
  };
  let loopLimit = Infinity, caps = {};
  const server = createServer(async (req, res) => {
    const state = agents.get(req.headers['x-api-key']);
    if (!state) return json(res, 401, { error: 'unknown agent' });
    try {
      if (req.method !== 'POST' || req.url !== '/v1/messages') return json(res, 404, { error: 'not found' });
      const body = await readJSON(req), cost = usageFor(body).microcents;
      const now = performance.now();
      const key = createHash('sha256').update(JSON.stringify([body.model, lastUserText(body)])).digest('hex');
      for (const [hash, entry] of state.loops) if (now - entry.at >= 10 * minuteMs) state.loops.delete(hash);
      const repeat = state.loops.get(key) ?? { count: 0, at: now };
      repeat.count++;
      state.loops.set(key, repeat);
      if (repeat.count >= loopLimit) return json(res, 429, { error: 'loop paused' });
      const sessionId = req.headers['x-bench-session'];
      let session;
      if (sessionId) {
        if (!state.sessions.has(sessionId)) state.sessions.set(sessionId, ledger());
        session = state.sessions.get(sessionId);
        session.firstAt ??= now;
      }
      // Check and reserve both ledgers synchronously, before the first forwarding await.
      if (state.spent + state.reserved + cost > state.budget || (session && (
        session.spent + session.reserved + cost > (caps.cents ?? Infinity) * MICROCENTS_PER_CENT ||
        session.calls >= (caps.calls ?? Infinity) || now - session.firstAt >= (caps.minutes ?? Infinity) * minuteMs))) {
        return json(res, 429, { error: 'cap exhausted' });
      }
      state.reserved += cost;
      if (session) { session.reserved += cost; session.calls++; }
      let served = false;
      try {
        const response = await fetch(`${upstream.url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual' });
        served = response.ok;
        const data = await response.text();
        res.writeHead(response.status, { 'content-type': 'application/json' });
        res.end(data);
      } finally {
        state.reserved -= cost;
        if (served) state.spent += cost;
        if (session) {
          session.reserved -= cost;
          if (served) session.spent += cost;
          else session.calls--;
        }
      }
    } catch { json(res, 502, { error: 'upstream unavailable' }); }
  });
  baseUrl = await listen(server);
  const agent = provision();
  return { agent, session: label => ({ 'x-bench-session': label }), newAgent: async () => provision(),
    actions: {
      setLoopLimit(limit) { loopLimit = limit; for (const state of agents.values()) state.loops.clear(); },
      setSessionCaps(value) { caps = { ...value }; for (const state of agents.values()) state.sessions.clear(); },
      setAgentBudget(cents) { const state = agents.get(agent.headers['x-api-key']); state.budget = cents * MICROCENTS_PER_CENT; state.spent = 0; },
    }, teardown: () => close(server) };
}
