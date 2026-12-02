'use strict';
// Opt-in transport fixture for the gateway process, never the benchmark runner.
if (process.env.RUNAWAY_BENCH_INTERCEPT !== '1') {
  throw new Error('Anthropic fixture requires RUNAWAY_BENCH_INTERCEPT=1');
}
const dns = require('node:dns');
const tls = require('node:tls');
const { writeFileSync } = require('node:fs');
const { resolve, join } = require('node:path');
const port = Number(process.env.RUNAWAY_BENCH_TLS_PORT);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('RUNAWAY_BENCH_TLS_PORT must be 1024..65535');
const host = 'api.anthropic.com';
const answer = options => options?.all ? [{ address: '127.0.0.1', family: 4 }] : { address: '127.0.0.1', family: 4 };
const lookup = dns.lookup;
dns.lookup = function (hostname, options, callback) {
  if (hostname !== host) return lookup.apply(this, arguments);
  if (typeof options === 'function') { callback = options; options = undefined; }
  const value = answer(options);
  process.nextTick(() => Array.isArray(value) ? callback(null, value) : callback(null, value.address, value.family));
};
const promiseLookup = dns.promises.lookup;
dns.promises.lookup = function (hostname, options) {
  return hostname === host ? Promise.resolve(answer(options)) : promiseLookup.apply(this, arguments);
};
// Undici and node:https both call tls.connect(options). Retain SNI and certificate
// verification for the provider name while changing only the destination socket.
const connect = tls.connect;
tls.connect = function (...args) {
  let options;
  if (typeof args[0] === 'object') options = { ...args.shift() };
  else if (typeof args[0] === 'number' || /^\d+$/.test(args[0])) {
    options = { port: args.shift() };
    if (typeof args[0] === 'string') options.host = args.shift();
    if (typeof args[0] === 'object') options = { ...options, ...args.shift() };
  } else return connect.apply(this, args);
  if (options.host === host && Number(options.port ?? 443) === 443) {
    options = { ...options, host: '127.0.0.1', port, servername: options.servername || host };
  }
  return connect.call(this, options, ...args);
};
// The runner checks this local marker before it provisions a default-endpoint key.
// This is an operator setup check, not an authentication boundary.
if (process.env.RUNAWAY_BENCH_TLS_DIR) {
  const dir = resolve(process.env.RUNAWAY_BENCH_TLS_DIR);
  if (resolve(process.env.NODE_EXTRA_CA_CERTS || '.') !== join(dir, 'ca.pem')) {
    throw new Error('NODE_EXTRA_CA_CERTS must name the fixture ca.pem');
  }
  writeFileSync(join(dir, `intercept-${process.pid}.json`), JSON.stringify({ pid: process.pid, port, ca: join(dir, 'ca.pem') }), { mode: 0o600 });
}
console.error(`runaway-bench Anthropic intercept active: ${host}:443 -> 127.0.0.1:${port}`);
