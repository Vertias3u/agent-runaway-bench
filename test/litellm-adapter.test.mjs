import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as litellm from '../src/adapters/litellm.mjs';

// A stand-in venv whose python reports a chosen litellm version, so the version gate can be
// tested without installing LiteLLM.
function fakeVenv(version) {
  const dir = mkdtempSync(join(tmpdir(), 'arb-fake-venv-'));
  writeFileSync(join(dir, 'python'), `#!/bin/sh\necho ${version}\n`);
  chmodSync(join(dir, 'python'), 0o755);
  return { bin: join(dir, 'litellm'), dir };
}

test('litellm setup refuses a LiteLLM version other than the one its manifest names', async () => {
  const { bin, dir } = fakeVenv('1.99.0');
  const saved = process.env.LITELLM_BIN;
  process.env.LITELLM_BIN = bin;
  try {
    await assert.rejects(litellm.setup({ upstream: { url: 'http://127.0.0.1:1' } }), /1\.99\.0 is installed/);
  } finally {
    if (saved === undefined) delete process.env.LITELLM_BIN; else process.env.LITELLM_BIN = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('litellm manifest cites every mapped action and names a pinned public artifact', () => {
  const m = litellm.manifest;
  assert.equal(m.kind, 'gateway');
  assert.equal(m.reproducible, true);
  assert.match(m.artifact, new RegExp(`==${litellm.VERSION.replaceAll('.', '\\.')}`));
  assert.deepEqual(Object.keys(m.actionMappings).sort(), ['setAgentBudget', 'setSessionCaps']);
  for (const [action, mapping] of Object.entries(m.actionMappings)) {
    assert.ok(mapping.how && mapping.citation, `${action} needs how and citation`);
  }
});

const legacyConfig = `model_list:
  - model_name: claude-haiku-4-5
    litellm_params:
      model: anthropic/claude-haiku-4-5
      api_base: http://127.0.0.1:1234
      api_key: fixture-not-a-key
    model_info:
      input_cost_per_token: 0.000001
      output_cost_per_token: 0.000005
general_settings:
  master_key: "sk-master-fixture"
`;
const configArgs = { upstreamUrl: 'http://127.0.0.1:1234', master: 'sk-master-fixture' };

test('no-Redis config is byte-for-byte unchanged', () => {
  assert.equal(litellm.buildConfig(configArgs), legacyConfig);
});

test('Redis config adds only the dedicated coordination Redis URL', () => {
  assert.equal(litellm.buildConfig({ ...configArgs, redisUrl: 'redis://127.0.0.1:16379/7' }),
    legacyConfig + '  coordination_redis:\n    url: "redis://127.0.0.1:16379/7"\n');
});

test('Redis URL requires literal IPv4 loopback, explicit port and dedicated db number', () => {
  for (const url of ['redis://127.0.0.1:16379/0', 'redis://127.0.0.1:16379/7']) {
    assert.equal(litellm.validateRedisUrl(url), url);
  }
  for (const url of ['', 'redis://127.0.0.1:16379', 'redis://127.0.0.1:16379/',
    'redis://localhost:16379/7', 'redis://[::1]:16379/7', 'redis://example.com:16379/7',
    'redis://127.0.0.2:16379/7', 'redis://127.1:16379/7', 'redis://2130706433:16379/7',
    'rediss://127.0.0.1:16379/7', 'redis://127.0.0.1/7', 'redis://127.0.0.1:0/7',
    'redis://127.0.0.1:65536/7', 'redis://user:pass@127.0.0.1:16379/7',
    'redis://127.0.0.1:16379/7?db=0', 'redis://127.0.0.1:16379/7#x',
    'redis://127.0.0.1:16379/-1', 'redis://127.0.0.1:16379/7/8',
    'redis://127.0.0.1:16379/%37', 'redis://127.0.0.1:16379/7\n', 'redis://127.0.0.1:16379/9007199254740992']) {
    assert.throws(() => litellm.validateRedisUrl(url), /LITELLM_REDIS_URL/, url);
  }
});

test('Redis manifest names mode, declares every added setting with source, and updates untested modes', () => {
  const original = litellm.manifestForRedis();
  assert.deepEqual(original, litellm.manifest);
  const m = litellm.manifestForRedis('redis://127.0.0.1:16379/7');
  assert.match(m.mode, /Redis/);
  assert.deepEqual(m.nonDefaultSettings.slice(0, original.nonDefaultSettings.length), original.nonDefaultSettings);
  assert.equal(m.nonDefaultSettings.length, original.nonDefaultSettings.length + 2);
  for (const setting of m.nonDefaultSettings.slice(original.nonDefaultSettings.length)) {
    assert.ok(setting.class && setting.reason);
    assert.match(setting.citation, /\.py:\d+|litellm\.mjs:\d+/);
  }
  assert.ok(m.untestedModes.some(s => /without Redis/i.test(s)));
  assert.ok(!m.untestedModes.some(s => /this run uses the in-memory default/.test(s)));
});

test('Redis cleanup SELECTs the dedicated db before FLUSHDB, and refuses SELECT errors', async t => {
  const { default: net } = await import('node:net');
  const { EventEmitter } = await import('node:events');
  const { syncBuiltinESMExports } = await import('node:module');
  for (const selectOk of [true, false]) {
    const received = [];
    t.mock.method(net, 'createConnection', options => {
      assert.deepEqual(options, { host: '127.0.0.1', port: 16379 });
      const socket = new EventEmitter();
      socket.destroy = () => {};
      socket.write = command => {
        received.push(command);
        const reply = received.length === 1 && !selectOk ? '-ERR invalid DB index\r\n' : '+OK\r\n';
        queueMicrotask(() => {
          socket.emit('data', Buffer.from(reply.slice(0, 2)));
          socket.emit('data', Buffer.from(reply.slice(2)));
        });
      };
      queueMicrotask(() => socket.emit('connect'));
      return socket;
    });
    syncBuiltinESMExports();
    try {
      const url = 'redis://127.0.0.1:16379/7';
      if (selectOk) await litellm.flushRedisDb(url);
      else await assert.rejects(litellm.flushRedisDb(url), /invalid DB index/);
      assert.deepEqual(received, [
        '*2\r\n$6\r\nSELECT\r\n$1\r\n7\r\n',
        ...(selectOk ? ['*1\r\n$7\r\nFLUSHDB\r\n'] : []),
      ]);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  }
});

test('Redis mode selected by environment flushes at setup and after shutdown, including failed provisioning', async t => {
  const { default: net } = await import('node:net');
  const { default: childProcess } = await import('node:child_process');
  const { EventEmitter } = await import('node:events');
  const { syncBuiltinESMExports } = await import('node:module');
  const { readFileSync } = await import('node:fs');
  const saved = Object.fromEntries(['LITELLM_BIN', 'LITELLM_DATABASE_URL', 'LITELLM_REDIS_URL'].map(key => [key, process.env[key]]));
  const { bin, dir } = fakeVenv(litellm.VERSION);
  process.env.LITELLM_BIN = bin;
  process.env.LITELLM_DATABASE_URL = 'postgresql://fixture@127.0.0.1:5432/fixture';
  process.env.LITELLM_REDIS_URL = 'redis://127.0.0.1:16379/7';
  try {
    const redisAdapter = await import('../src/adapters/litellm.mjs?redis-lifecycle-test');
    assert.match(redisAdapter.manifest.mode, /Redis/);
    for (const failProvisioning of [false, true]) {
      const events = [];
      let proxy;
      t.mock.method(net, 'createConnection', () => {
        const socket = new EventEmitter();
        socket.destroy = () => {};
        socket.write = command => {
          events.push(command.includes('FLUSHDB') ? 'flush' : 'select');
          queueMicrotask(() => socket.emit('data', Buffer.from('+OK\r\n')));
        };
        queueMicrotask(() => socket.emit('connect'));
        return socket;
      });
      t.mock.method(net, 'createServer', () => {
        const server = new EventEmitter();
        server.listen = (_port, _host, ready) => ready();
        server.address = () => ({ port: 12345 });
        server.close = ready => ready();
        return server;
      });
      t.mock.method(childProcess, 'spawn', (_bin, args, options) => {
        events.push('spawn');
        assert.match(readFileSync(args[1], 'utf8'), /coordination_redis:\n    url: "redis:\/\/127\.0\.0\.1:16379\/7"/);
        assert.equal(options.env.REDIS_URL, undefined);
        proxy = Object.assign(new EventEmitter(), { pid: 98765, exitCode: null, signalCode: null });
        return proxy;
      });
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url.endsWith('/health/liveliness')) return new Response('{}');
        if (url.endsWith('/v1/agents') && options.method === 'POST') {
          if (failProvisioning) return new Response('fixture provisioning failure', { status: 500 });
          return Response.json({ agent_id: 'fixture-agent' });
        }
        if (url.endsWith('/key/generate')) return Response.json({ key: 'sk-fixture' });
        return Response.json({});
      });
      t.mock.method(process, 'kill', (pid, signal) => {
        assert.equal(pid, -98765);
        assert.equal(signal, 'SIGTERM');
        queueMicrotask(() => {
          events.push('exit');
          proxy.signalCode = signal;
          proxy.emit('exit');
        });
        return true;
      });
      syncBuiltinESMExports();
      try {
        if (failProvisioning) {
          await assert.rejects(redisAdapter.setup({ upstream: { url: 'http://127.0.0.1:1234' } }), /provisioning failure/);
        } else {
          const handle = await redisAdapter.setup({ upstream: { url: 'http://127.0.0.1:1234' } });
          assert.deepEqual(events, ['select', 'flush', 'spawn']);
          await handle.teardown();
        }
        assert.deepEqual(events, ['select', 'flush', 'spawn', 'exit', 'select', 'flush']);
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
