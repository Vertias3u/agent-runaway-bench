import { test } from 'node:test';
import assert from 'node:assert/strict';

test('priced PassControl provisions default provider and applies session cents and agent budget', async t => {
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-local-test';
  process.env.UPSTASH_REDIS_REST_URL = 'http://127.0.0.1:8001';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fake-local-test';
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'bench-adapter-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const adapter0 = async d => (await import(`../src/adapters/passcontrol.mjs?test=priced0`)).setup({ upstream: { url: 'https://127.0.0.1:18443', priced: true, tlsDir: d, port: 18443 } });
  const { spawnSync } = await import('node:child_process');
  const dead = spawnSync('true').pid;
  // Live 2026-12-02: Next starts several preloaded processes; the last marker written was a dead one.
  await writeFile(join(dir, `intercept-${dead}.json`), JSON.stringify({ pid: dead, port: 18443, ca: join(dir, 'ca.pem') }));
  await assert.rejects(adapter0(dir), /no live preloaded gateway process/);
  await writeFile(join(dir, `intercept-${process.pid}.json`), JSON.stringify({ pid: process.pid, port: 18443, ca: join(dir, 'ca.pem') }));
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    seen.push({ url, method: options.method, body });
    const value = url.endsWith('/api/version') ? { version: '2.0.0' }
      : url.endsWith('/auth/v1/admin/users') ? { id: 'user-test' }
      : url.endsWith('/store_provider_key_for_user') ? 'credential-test'
      : url.endsWith('/rest/v1/agents') ? [{ id: 'agent-test' }]
      : {};
    return Response.json(value);
  });
  const adapter = await import(`../src/adapters/passcontrol.mjs?test=priced`);
  const handle = await adapter.setup({ upstream: { url: 'https://127.0.0.1:18443', priced: true, tlsDir: dir, port: 18443 } });
  assert.equal(await handle.actions.setSessionCaps({ cents: 1 }), undefined);
  assert.equal(await handle.actions.setAgentBudget(1), undefined);
  assert.ok(!seen.some(r => r.body?.endpoint_base_url));
  assert.ok(seen.some(r => r.body?.policy?.session_caps?.cents === 1));
  assert.ok(seen.some(r => r.url.endsWith('/api/control/v1/agents/agent-test') && r.method === 'PATCH' && r.body.budget_cents === 1));
  await rm(join(dir, `intercept-${process.pid}.json`));
  await rm(join(dir, `intercept-${dead}.json`));
  await writeFile(join(dir, `intercept-${process.pid}.json`), JSON.stringify({ pid: process.pid, port: 9999, ca: join(dir, 'ca.pem') }));
  await assert.rejects(adapter.setup({ upstream: { priced: true, tlsDir: dir, port: 18443 } }), /does not match/);
  assert.equal(handle.fixtureMode, 'priced-anthropic-tls');
  const legacy = await adapter.setup({ upstream: { url: 'http://127.0.0.1:18443' } });
  assert.equal((await legacy.actions.setSessionCaps({ cents: 1 })).offered, false);
  assert.equal((await legacy.actions.setAgentBudget(1)).offered, false);
  await legacy.actions.setSessionCaps({ calls: 10 });
  await legacy.actions.setLoopLimit(5);
  assert.ok(seen.some(r => r.body?.endpoint_base_url === 'http://127.0.0.1:18443/v1'));
  assert.ok(seen.some(r => r.body?.p_provider === 'anthropic' && r.body.p_plaintext.startsWith('sk-ant-api03-bench')));
});
