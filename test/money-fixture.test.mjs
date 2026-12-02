import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { start } from '../src/fake-upstream.mjs';

const preload = resolve('src/fixture/anthropic-intercept.cjs');
function child(code, env = {}, args = []) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [...args, '-e', code], { env: { ...process.env, NODE_OPTIONS: '', NODE_EXTRA_CA_CERTS: '', ...env } });
    let stdout = '', stderr = '';
    p.stdout.on('data', x => stdout += x); p.stderr.on('data', x => stderr += x);
    p.on('error', reject); p.on('close', status => resolve({ status, stdout, stderr }));
  });
}

test('preload refuses without flag; exact DNS match only, callback and promise forms', async () => {
  const refused = await child('', {}, ['--require', preload]);
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, /RUNAWAY_BENCH_INTERCEPT=1/);
  const result = await child(`
    const assert = require('node:assert/strict'), dns = require('node:dns');
    dns.lookup = (host, opts, cb) => { if (typeof opts === 'function') cb = opts; cb(null, 'unchanged', 4); };
    dns.promises.lookup = async () => ({ address: 'unchanged', family: 4 });
    require(${JSON.stringify(preload)});
    dns.lookup('api.anthropic.com', (e, address, family) => { assert.ifError(e); assert.equal(address, '127.0.0.1'); assert.equal(family, 4); });
    dns.lookup('api.anthropic.com', { all: true }, (e, a) => assert.deepEqual(a, [{ address: '127.0.0.1', family: 4 }]));
    for (const host of ['localhost', 'api.anthropic.com.evil', 'API.anthropic.com']) {
      dns.lookup(host, (e, a) => assert.equal(a, 'unchanged'));
    }
    (async () => {
      assert.deepEqual(await dns.promises.lookup('api.anthropic.com'), { address: '127.0.0.1', family: 4 });
      assert.deepEqual(await dns.promises.lookup('api.anthropic.com', { all: true }), [{ address: '127.0.0.1', family: 4 }]);
      assert.equal((await dns.promises.lookup('elsewhere')).address, 'unchanged');
    })().catch(e => { console.error(e); process.exitCode = 1; });
  `, { RUNAWAY_BENCH_INTERCEPT: '1', RUNAWAY_BENCH_TLS_PORT: '18443' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.trim().split('\n').length, 1);
  assert.match(result.stderr, /active/);
});

test('TLS fixture: fetch and HTTPS trust the CA, default host:443 maps to loopback; no CA refuses', async t => {
  const { createCertificates } = await import('../src/fixture/certificates.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'bench-money-test-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await createCertificates(dir);
  let up;
  try { up = await start({ tlsDir: dir }); }
  catch (e) { if (['EPERM', 'EACCES'].includes(e.code)) { t.skip(e.code); return; } throw e; }
  t.after(() => up.close());
  const env = { RUNAWAY_BENCH_INTERCEPT: '1', RUNAWAY_BENCH_TLS_PORT: String(new URL(up.url).port), NODE_EXTRA_CA_CERTS: join(dir, 'ca.pem') };
  const code = `
    (async () => {
      const body = { model: 'claude-haiku-4-5', max_tokens: 100, messages: [{ role: 'user', content: '[run:tls]hello' }] };
      const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: JSON.stringify(body) });
      const m = await r.json(); require('node:assert/strict').deepEqual(m.usage, { input_tokens: 4, output_tokens: 100 });
      await new Promise((ok, fail) => require('node:https').get('https://api.anthropic.com/v1/models', r => { r.resume(); r.on('end', ok); }).on('error', fail));
    })().catch(e => { console.error(e); process.exitCode = 1; });
  `;
  const good = await child(code, env, ['--require', preload]);
  assert.equal(good.status, 0, good.stderr); assert.equal(up.served('tls').length, 1);
  const bad = await child(code, { ...env, NODE_EXTRA_CA_CERTS: '' }, ['--require', preload]);
  assert.notEqual(bad.status, 0); assert.match(bad.stderr, /certificate|issuer/i);
  assert.equal(up.served('tls').length, 1);
});

test('TLS mapping preserves SNI, verification and all unrelated destinations without sockets', async () => {
  const result = await child(`
    const assert = require('node:assert/strict'), tls = require('node:tls');
    let seen;
    tls.connect = (...args) => { seen = args; return 'stub'; };
    require(${JSON.stringify(preload)});
    const callback = () => {};
    const original = { host: 'api.anthropic.com', port: 443, rejectUnauthorized: true };
    assert.equal(tls.connect(original, callback), 'stub');
    assert.deepEqual(seen, [{ ...original, host: '127.0.0.1', port: 18443, servername: 'api.anthropic.com' }, callback]);
    assert.equal(original.host, 'api.anthropic.com');
    tls.connect(443, 'api.anthropic.com', { rejectUnauthorized: true }, callback);
    assert.equal(seen[0].host, '127.0.0.1'); assert.equal(seen[0].servername, 'api.anthropic.com');
    for (const options of [{ host: 'elsewhere', port: 443 }, { host: 'api.anthropic.com', port: 8443 }, { host: '127.0.0.1', port: 443 }]) {
      tls.connect(options, callback); assert.deepEqual(seen, [options, callback]);
    }
  `, { RUNAWAY_BENCH_INTERCEPT: '1', RUNAWAY_BENCH_TLS_PORT: '18443' });
  assert.equal(result.status, 0, result.stderr);
});

test('installed PassControl Next EdgeRuntime reaches mapped TLS connector (optional local source probe)', async t => {
  if (!process.env.PASSCONTROL_CHECKOUT) { t.skip('Set PASSCONTROL_CHECKOUT to probe its installed Next runtime'); return; }
  const runtimePath = join(process.env.PASSCONTROL_CHECKOUT, 'node_modules/next/dist/compiled/edge-runtime');
  const result = await child(`
    const assert = require('node:assert/strict'), tls = require('node:tls');
    let seen;
    tls.connect = options => { seen = options; throw new Error('socket-free connector probe'); };
    require(${JSON.stringify(preload)});
    const { EdgeRuntime } = require(${JSON.stringify(runtimePath)});
    new EdgeRuntime().evaluate("fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{}' })").then(
      () => { throw new Error('Expected stub refusal'); },
      () => { assert.equal(seen.host, '127.0.0.1'); assert.equal(seen.port, 18443); assert.equal(seen.servername, 'api.anthropic.com'); assert.notEqual(seen.rejectUnauthorized, false); }
    ).catch(e => { console.error(e); process.exitCode = 1; });
  `, { RUNAWAY_BENCH_INTERCEPT: '1', RUNAWAY_BENCH_TLS_PORT: '18443' });
  assert.equal(result.status, 0, result.stderr);
});
