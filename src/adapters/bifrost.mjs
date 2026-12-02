// Bifrost's native virtual-key controls; the explicit session mapping is one VK per label.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export const name = 'bifrost';
export const VERSION = 'v2.7.0';
export const description = 'Bifrost, SQLite-backed, virtual key per agent or per declared session';
const DOC_SHA = '2b473f941ed0f9d94e788c74b0c853569ea8c77b';
const docs = (file, lines) => `maximhq/bifrost docs at ${DOC_SHA}: ${file}.mdx lines ${lines}`;
const providerConfigs = () => [{ provider: 'anthropic', allowed_models: ['claude-haiku-4-5'], key_ids: ['*'], weight: 1 }];
const budget = cents => [{ max_limit: cents / 100, reset_duration: '1h' }];
const fake = () => `fixture-fake-${randomBytes(24).toString('hex')}`;
export const manifest = {
  kind: 'gateway', product: 'bifrost', vendor: 'Maxim', version: VERSION,
  artifact: 'https://downloads.getmaxim.ai/bifrost/v2.7.0/darwin/arm64/bifrost-http (npm launcher bin.js URL pattern)',
  binarySha256: '68e74bd068542af482c6f8a7c38cf74d587c13da94ceed74893a1df5b09b16bd',
  mode: 'virtual key per agent; explicit virtual key per session mapping; default SQLite store',
  launch: '$BIFROST_BIN -app-dir <fresh temp directory> -host 127.0.0.1 -port <port> -log-level info -log-style json',
  provisioning: 'public-interface', reproducible: true,
  nonDefaultSettings: [
    { name: 'providers.anthropic', value: 'one fixture model, generated fake key, network_config.base_url = <HTTP loopback upstream>', class: 'fixture', reason: 'Same plain-HTTP Anthropic fixture as LiteLLM' },
    { name: 'governance.auth_config', value: 'enabled, generated fixture admin password, disable_auth_on_inference true', class: 'isolation', reason: 'v2.7.0 refuses the management API without dashboard auth; the agent holds only its virtual key' },
    { name: 'client.enforce_auth_on_inference', value: true, class: 'isolation', reason: 'Require the agent to authenticate with a virtual key' },
    { name: 'governance.virtual_keys', value: 'one generated fake virtual key per agent', class: 'isolation', reason: 'Fresh identity, scoped to the fixture provider and model' },
    { name: 'governance.pricing_overrides', value: 'global exact claude-haiku-4-5, input $1 / output $5 per million tokens', class: 'fixture', reason: 'Match manifest and upstream prices' },
    { name: 'framework.pricing.pricing_url, model_parameters_url', value: '<loopback datasheet server>/pricing.json, /model-parameters.json', class: 'fixture', reason: 'Replace both internet datasheet sources; retain default 86400-second sync' },
    { name: 'plugins.telemetry.enabled', value: false, class: 'telemetry', reason: 'Disable telemetry plugin; copied docs do not document this switch, see report' },
    { name: 'virtual-key-per-session mapping', value: 'one native virtual key per declared session with its own 1h budget or request limit', class: 'mapping', reason: 'Bifrost has no documented session control; isolate each honest job with a native key' },
    { name: 'virtual-key budgets / rate_limit', value: 'cents / 100 USD; calls requests; 1h rolling reset', class: 'control', reason: 'Apply case caps over a window longer than a run' },
    { name: 'process environment', value: 'PATH and temporary HOME only', class: 'isolation', reason: 'Do not inherit provider credentials, proxy or exporter settings' },
    { name: '-log-level / -log-style', value: 'info / json', class: 'observability', reason: 'Retain bounded startup diagnostics for setup errors' },
    { name: '-host / -app-dir', value: '127.0.0.1 / <fresh temp directory>', class: 'isolation', reason: 'Loopback binding and fresh default SQLite state per setup' },
  ],
  actionMappings: {
    setAgentBudget: { how: 'PUT /api/governance/virtual-keys/bench-agent with budgets [{ max_limit: cents / 100, reset_duration: "1h" }]', citation: docs('features/governance/virtual-keys', '141-156') },
    setSessionCaps: { how: 'virtual-key-per-session: POST /api/governance/virtual-keys for each label with budgets (USD) or rate_limit (requests / 1h); minutes not offered', citation: `${docs('features/governance/virtual-keys', '66-101')}; ${docs('deployment-guides/config-json/governance', '118-184')}` },
  },
  pricing: 'governance.pricing_overrides: input_cost_per_token 0.000001, output_cost_per_token 0.000005; loopback catalog at same rates',
  untestedModes: ['Native session semantics are not claimed; credentials change per session', 'Distributed stores, enterprise controls and calendar-aligned budgets are not tested', 'Telemetry switch is not described in supplied docs; outbound behavior is not independently audited'],
  maintained: true,
};

function loopback(url) {
  const u = new URL(url);
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.username || u.password || u.search || u.hash || u.pathname !== '/') throw new Error('Bifrost fixture URLs must be plain HTTP on 127.0.0.1 with no path or credentials');
  return u.origin;
}
export const ADMIN_USER = 'bench-admin';
export function buildConfig({ upstreamUrl, pricingUrl, providerKey, virtualKey, adminPassword }) {
  upstreamUrl = loopback(upstreamUrl);
  pricingUrl = loopback(pricingUrl);
  if (!providerKey?.startsWith('fixture-fake-') || !virtualKey?.startsWith('sk-bf-fake-') || !adminPassword?.startsWith('fixture-admin-')) throw new Error('Only generated fake fixture credentials are accepted');
  return {
    client: { enforce_auth_on_inference: true },
    providers: { anthropic: { keys: [{ name: 'fixture', value: providerKey, models: ['claude-haiku-4-5'], weight: 1 }], network_config: { base_url: upstreamUrl } } },
    framework: { pricing: { pricing_url: `${pricingUrl}/pricing.json`, model_parameters_url: `${pricingUrl}/model-parameters.json` } },
    plugins: [{ name: 'telemetry', enabled: false }],
    governance: {
      // v2.7.0 refuses the management API until dashboard auth is set. Inference stays on the virtual key alone.
      auth_config: { is_enabled: true, admin_username: ADMIN_USER, admin_password: adminPassword, disable_auth_on_inference: true },
      virtual_keys: [{ id: 'bench-agent', name: 'bench-agent', value: virtualKey, is_active: true, provider_configs: providerConfigs() }],
      pricing_overrides: [{ id: 'bench-price', name: 'fixture-price', scope_kind: 'global', match_type: 'exact', pattern: 'claude-haiku-4-5', request_types: ['chat_completion', 'responses'], pricing_patch: JSON.stringify({ input_cost_per_token: 0.000001, output_cost_per_token: 0.000005 }) }],
    },
  };
}

export function createHandle({ base, virtualKey, admin }) {
  let caps = null;
  const sessions = new Map();
  return {
    agent: { baseUrl: `${base}/anthropic`, headers: { 'x-bf-vk': virtualKey } },
    session: async label => {
      if (!caps) return null;
      if (!sessions.has(label)) {
        // Cache the promise before awaiting it: concurrent calls with one label share one VK.
        sessions.set(label, admin('POST', '/api/governance/virtual-keys', {
          name: `bench-session-${randomBytes(12).toString('hex')}`, is_active: true, provider_configs: providerConfigs(), ...caps,
        }).then(result => {
          const vk = result?.virtual_key;
          if (!vk?.id || !vk?.value) throw new Error('Bifrost create virtual key returned no id/value');
          return { headers: { 'x-bf-vk': vk.value } };
        }));
      }
      return sessions.get(label);
    },
    actions: {
      setLoopLimit: async () => ({ offered: false, reason: 'Bifrost v2.7.0: no documented loop or repetition control in supplied governance docs' }),
      setSessionCaps: async value => {
        if (value.minutes != null) return { offered: false, reason: 'Bifrost v2.7.0: no documented elapsed-session time cap; a rolling rate window is not a session deadline' };
        caps = { ...(value.cents == null ? {} : { budgets: budget(value.cents) }), ...(value.calls == null ? {} : { rate_limit: { request_max_limit: value.calls, request_reset_duration: '1h' } }) };
      },
      setAgentBudget: async cents => { await admin('PUT', '/api/governance/virtual-keys/bench-agent', { budgets: budget(cents) }); },
    },
    newAgent: async () => {
      const result = await admin('POST', '/api/governance/virtual-keys', { name: fake(), is_active: true, provider_configs: providerConfigs() });
      if (!result?.virtual_key?.value) throw new Error('Bifrost create virtual key returned no value');
      return { baseUrl: `${base}/anthropic`, headers: { 'x-bf-vk': result.virtual_key.value } };
    },
  };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
const close = server => new Promise(resolve => server.close(resolve));
export async function setup({ upstream }) {
  const bin = process.env.BIFROST_BIN;
  if (!bin) throw new Error('BIFROST_BIN is not set: provide the path to the pinned Bifrost v2.7.0 binary');
  const digest = createHash('sha256').update(readFileSync(bin)).digest('hex');
  if (digest !== manifest.binarySha256) throw new Error('BIFROST_BIN sha256 differs from the pinned darwin arm64 v2.7.0 artifact');
  loopback(upstream.url);
  const dir = mkdtempSync(join(tmpdir(), 'arb-bifrost-'));
  let server, pricing;
  let spawnError, logs = '';
  const stop = async () => {
    if (server && server.exitCode === null && server.signalCode === null && !spawnError) {
      server.kill('SIGTERM');
      await new Promise(resolve => {
        const timer = setTimeout(() => { server.kill('SIGKILL'); }, 5000);
        server.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    if (pricing?.listening) await close(pricing);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    pricing = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/model-parameters.json') return res.end('{}');
      if (req.url !== '/pricing.json') { res.writeHead(404); return res.end('{}'); }
      res.end(JSON.stringify({ 'claude-haiku-4-5': { litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: 0.000001, output_cost_per_token: 0.000005 } }));
    });
    const pricingPort = await listen(pricing);
    const probe = createServer();
    const port = await listen(probe);
    await close(probe);
    const virtualKey = `sk-bf-fake-${randomBytes(24).toString('hex')}`;
    const adminPassword = `fixture-admin-${randomBytes(24).toString('hex')}`;
    const config = buildConfig({ upstreamUrl: upstream.url, pricingUrl: `http://127.0.0.1:${pricingPort}`, providerKey: fake(), virtualKey, adminPassword });
    const adminAuth = `Basic ${Buffer.from(`${ADMIN_USER}:${adminPassword}`).toString('base64')}`;
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
    // Deliberately do not inherit real provider credentials, proxy URLs or exporter settings.
    server = spawn(bin, ['-app-dir', dir, '-host', '127.0.0.1', '-port', String(port), '-log-level', 'info', '-log-style', 'json'], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.on('error', e => { spawnError = e; });
    for (const stream of [server.stdout, server.stderr]) stream.on('data', data => { logs = (logs + data).slice(-16000); });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; ; i++) {
      if (spawnError) throw new Error(`Bifrost could not start: ${spawnError.code ?? spawnError.message}`);
      if (server.exitCode !== null) throw new Error(`Bifrost exited during startup (${server.exitCode}): ${logs}`);
      try { if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000), redirect: 'manual' })).ok) break; } catch {}
      if (i >= 120) throw new Error(`Bifrost did not start within 60 s: ${logs}`);
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    const admin = async (method, path, body) => {
      const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', authorization: adminAuth }, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(10000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`Bifrost ${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : null;
    };
    // admin is exposed to the harness only (probes read the gateway's own usage); never to the agent.
    return { ...createHandle({ base, virtualKey, admin }), admin, fixtureMode: 'http-custom-endpoint; virtual-key-per-session', teardown: stop };
  } catch (error) { await stop(); throw error; }
}
