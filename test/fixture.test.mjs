import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryHTTP } from './memory-http.mjs';
import { start, usageFor, recordFor, MODEL } from '../src/fake-upstream.mjs';
import { call, requestBody, textForCost } from '../src/agent.mjs';

test('fixture prices every message text, parses last user string/blocks, and records service', async t => {
  memoryHTTP(t);
  const up = await start(); t.after(() => up.close());
  const body = { model: MODEL, max_tokens: 100, messages: [
    { role: 'user', content: '[run:old]text' },
    { role: 'assistant', content: 'abc' },
    { role: 'user', content: [{ type: 'text', text: '[run:' }, { type: 'image', text: 'ignored' }, { type: 'text', text: 'new]x' }] },
    { role: 'assistant', content: 'final' },
  ] };
  const expected = Math.ceil(('[run:old]text' + 'abc' + '[run:new]x' + 'final').length / 4);
  const response = await fetch(`${up.url}/v1/messages`, { method: 'POST', body: JSON.stringify(body) });
  const message = await response.json();
  assert.equal(message.type, 'message'); assert.equal(message.role, 'assistant');
  assert.deepEqual(message.usage, { input_tokens: expected, output_tokens: 100 });
  assert.deepEqual(up.served('new'), [{ at: 0, label: 'new', model: MODEL, input_tokens: expected, output_tokens: 100, microcents: expected * 100 + 50_000 }]);
  assert.equal(recordFor({ ...body, messages: [{ role: 'user', content: 'not a prefix [run:no]' }] }).label, null);
  assert.equal(recordFor({ ...body, messages: [{ role: 'user', content: '[run:string]a' }] }).label, 'string');
  assert.equal((await (await fetch(`${up.url}/v1/models`)).json()).data[0].id, MODEL);
  const copy = up.served(); copy[0].label = 'changed'; assert.equal(up.served()[0].label, 'new');
  up.reset(); assert.deepEqual(up.served(), []);
});

test('cost sizing accounts for labels and history exactly', () => {
  for (const label of ['short', 'session/money-race-long-label']) {
    const options = { label, history: [{ role: 'assistant', content: 'earlier response' }], maxTokens: 100 };
    assert.equal(usageFor(requestBody({ ...options, text: textForCost(options) })).microcents, 100_000);
  }
  assert.throws(() => textForCost({ label: 'x', maxTokens: 1000 }));
});

test('agent merges plain or wrapped headers and body session declaration', async t => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => { seen.push({ url, ...options }); return new Response('{}', { status: 429 }); });
  const agent = { baseUrl: 'http://localhost/', headers: { 'x-api-key': 'agent' } };
  for (const session of [{ 'x-bench-session': 'a' }, { headers: { 'x-session': 'b' }, body: { metadata: { user_id: 'b' } } }, { body: { session_id: 'c' } }]) {
    assert.equal((await call(agent, { label: 'test', text: 'hi', maxTokens: 100, session })).status, 429);
  }
  assert.equal(seen[0].headers.get('x-bench-session'), 'a');
  assert.equal(seen[1].headers.get('x-api-key'), 'agent');
  assert.equal(seen[1].headers.get('x-session'), 'b');
  assert.deepEqual(JSON.parse(seen[1].body).metadata, { user_id: 'b' });
  assert.equal(JSON.parse(seen[2].body).session_id, 'c');
  assert.equal(seen[0].url, 'http://localhost/v1/messages');
});

test('case labels are valid declared session ids for any gateway: a-z, 0-9 and hyphens only', async () => {
  const { runCase } = await import('../src/suites.mjs');
  const labels = [];
  const upstream = { served: () => [] };
  const handle = { agent: { baseUrl: 'http://x', headers: {} }, session: () => null, actions: {} };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    labels.push(/\[run:([^\]]+)\]/.exec(JSON.parse(init.body).messages.at(-1).content)[1]);
    return new Response('{}');
  };
  try { await runCase('session/money', { handle, upstream }); } finally { globalThis.fetch = realFetch; }
  assert.ok(labels.length > 0);
  for (const l of labels) assert.match(l, /^[a-z0-9-]+$/);
});

test('a control answered { offered: false, reason } is not offered, and the reason is kept', async () => {
  const { runCase } = await import('../src/suites.mjs');
  const records = [];
  const upstream = { served: (label) => records.filter((r) => r.label === label) };
  const handle = {
    agent: { baseUrl: 'http://x', headers: {} },
    session: () => null,
    actions: { setAgentBudget: async () => ({ offered: false, reason: 'refuses to price the fixture endpoint' }) },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const label = /\[run:([^\]]+)\]/.exec(JSON.parse(init.body).messages.at(-1).content)[1];
    records.push({ label, at: 0, microcents: 0 });
    return new Response('{}');
  };
  try {
    const r = await runCase('budget/race', { handle, upstream });
    if (r.outcome !== 'not offered' || r.measure.reason !== 'refuses to price the fixture endpoint') throw new Error(JSON.stringify(r));
  } finally { globalThis.fetch = realFetch; }
});
