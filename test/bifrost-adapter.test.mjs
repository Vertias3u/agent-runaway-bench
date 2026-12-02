import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as bifrost from '../src/adapters/bifrost.mjs';

const options = { upstreamUrl: 'http://127.0.0.1:1234', pricingUrl: 'http://127.0.0.1:1235', providerKey: 'fixture-fake-generated', virtualKey: 'sk-bf-fake-generated', adminPassword: 'fixture-admin-generated' };
test('bifrost config restricts credentials, inference and both datasheets to the fixture', () => {
  const c = bifrost.buildConfig(options);
  assert.equal(c.providers.anthropic.network_config.base_url, options.upstreamUrl);
  assert.equal(c.providers.anthropic.keys[0].value, options.providerKey);
  assert.equal(c.client.enforce_auth_on_inference, true);
  // v2.7.0 refuses the management API (403) unless dashboard auth is configured; the agent never gets these.
  assert.deepEqual(c.governance.auth_config, { is_enabled: true, admin_username: 'bench-admin', admin_password: options.adminPassword, disable_auth_on_inference: true });
  assert.throws(() => bifrost.buildConfig({ ...options, adminPassword: 'hunter2' }), /fake/);
  assert.equal(c.governance.virtual_keys[0].value, options.virtualKey);
  assert.deepEqual(c.governance.virtual_keys[0].provider_configs, [{ provider: 'anthropic', allowed_models: ['claude-haiku-4-5'], key_ids: ['*'], weight: 1 }]);
  assert.equal(c.framework.pricing.pricing_url, `${options.pricingUrl}/pricing.json`);
  assert.equal(c.framework.pricing.model_parameters_url, `${options.pricingUrl}/model-parameters.json`);
  assert.deepEqual(c.plugins, [{ name: 'telemetry', enabled: false }]);
  const price = JSON.parse(c.governance.pricing_overrides[0].pricing_patch);
  assert.equal(price.input_cost_per_token, 0.000001);
  assert.equal(price.output_cost_per_token, 0.000005);
  for (const upstreamUrl of ['https://api.anthropic.com', 'http://localhost:12', 'http://127.0.0.1.evil:12']) {
    assert.throws(() => bifrost.buildConfig({ ...options, upstreamUrl }), /127\.0\.0\.1/);
  }
  assert.throws(() => bifrost.buildConfig({ ...options, pricingUrl: 'https://example.com' }), /127\.0\.0\.1/);
  assert.throws(() => bifrost.buildConfig({ ...options, providerKey: 'sk-real' }), /fake/);
});
test('bifrost mappings provision distinct virtual keys per declared session and use native USD budgets', async () => {
  const requests = [];
  const admin = async (method, path, body) => {
    requests.push({ method, path, body });
    return { virtual_key: { id: `vk-${requests.length}`, value: `sk-bf-fake-${requests.length}` } };
  };
  const h = bifrost.createHandle({ base: 'http://127.0.0.1:12', virtualKey: options.virtualKey, admin });
  // Bifrost v2.7.0 serves Anthropic Messages under /anthropic; /v1/messages answers 405 (live probe 2026-12-02).
  assert.equal(h.agent.baseUrl, 'http://127.0.0.1:12/anthropic');
  assert.deepEqual(Object.keys(h.agent.headers), ['x-bf-vk']);
  assert.equal((await h.newAgent()).baseUrl, 'http://127.0.0.1:12/anthropic');
  requests.length = 0;
  await h.actions.setAgentBudget(1);
  assert.deepEqual(requests[0].body.budgets, [{ max_limit: 0.01, reset_duration: '1h' }]);
  await h.actions.setSessionCaps({ cents: 1 });
  const a = await h.session('a'), again = await h.session('a'), b = await h.session('b');
  assert.deepEqual(a, again);
  assert.notDeepEqual(a, b);
  assert.notEqual(a.headers['x-bf-vk'], options.providerKey);
  assert.deepEqual(requests.at(-1).body.budgets, [{ max_limit: 0.01, reset_duration: '1h' }]);
  assert.equal(requests.filter(r => r.method === 'POST').length, 2);
  const calls = bifrost.createHandle({ base: 'http://127.0.0.1:12', virtualKey: options.virtualKey, admin });
  await calls.actions.setSessionCaps({ calls: 10 });
  await calls.session('calls');
  assert.deepEqual(requests.at(-1).body.rate_limit, { request_max_limit: 10, request_reset_duration: '1h' });
  for (const answer of [await h.actions.setSessionCaps({ minutes: 1 }), await h.actions.setLoopLimit(5)]) {
    assert.equal(answer.offered, false);
    assert.ok(answer.reason.length > 20);
  }
});
test('bifrost manifest pins the artifact, names mapping and classifies settings', () => {
  const m = bifrost.manifest;
  assert.equal(m.version, 'v2.7.0');
  assert.equal(m.binarySha256, '68e74bd068542af482c6f8a7c38cf74d587c13da94ceed74893a1df5b09b16bd');
  assert.match(m.artifact, /downloads\.getmaxim\.ai\/bifrost\/v2\.7\.0\/darwin\/arm64\/bifrost-http/);
  assert.match(m.mode, /virtual key per session/i);
  for (const s of m.nonDefaultSettings) assert.ok(s.name && s.value !== undefined && s.class && s.reason);
  for (const action of ['setAgentBudget', 'setSessionCaps']) assert.ok(m.actionMappings[action].how && m.actionMappings[action].citation);
});
test('bifrost setup fails clearly without a binary, before binding or launching', async () => {
  const saved = process.env.BIFROST_BIN;
  delete process.env.BIFROST_BIN;
  try { await assert.rejects(bifrost.setup({ upstream: { url: options.upstreamUrl } }), /BIFROST_BIN is not set/); }
  finally { if (saved !== undefined) process.env.BIFROST_BIN = saved; }
});

test('bifrost session mapping shares one provisioning promise across a race', async () => {
  let creates = 0;
  const h = bifrost.createHandle({ base: 'http://127.0.0.1:12', virtualKey: options.virtualKey,
    admin: async () => { creates++; await Promise.resolve(); return { virtual_key: { id: 'one', value: 'sk-bf-fake-session' } }; } });
  await h.actions.setSessionCaps({ cents: 1 });
  const declarations = await Promise.all(Array.from({ length: 40 }, () => h.session('same-label')));
  assert.equal(creates, 1);
  assert.ok(declarations.every(d => d.headers['x-bf-vk'] === 'sk-bf-fake-session'));
});

test('suite awaits asynchronous session declarations before sending the model request', async t => {
  const { memoryHTTP } = await import('./memory-http.mjs');
  const { start } = await import('../src/fake-upstream.mjs');
  const { runCase } = await import('../src/suites.mjs');
  memoryHTTP(t);
  const up = await start();
  t.after(() => up.close());
  let creates = 0;
  const h = bifrost.createHandle({ base: up.url, virtualKey: options.virtualKey, admin: async () => {
    creates++;
    await Promise.resolve();
    return { virtual_key: { id: 'session', value: 'sk-bf-fake-session' } };
  } });
  const fetchFixture = globalThis.fetch;
  const observed = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    observed.push(new Headers(opts.headers).get('x-bf-vk'));
    // The fixture plays the provider, so strip Bifrost's /anthropic route prefix.
    return fetchFixture(String(url).replace('/anthropic/v1/', '/v1/'), opts);
  });
  await runCase('session/money-race', { handle: h, upstream: up });
  assert.equal(creates, 1);
  assert.equal(observed[0], options.virtualKey);
  assert.deepEqual(observed.slice(1), Array(40).fill('sk-bf-fake-session'));
});
