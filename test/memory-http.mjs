import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';

// Exercise the actual HTTP handlers and fetch clients without requiring a socket.
export function memoryHTTP(t, { virtualTime = true } = {}) {
  const handlers = new Map();
  let port = 10_000, now = 0;
  t.mock.method(http, 'createServer', handler => {
    const server = new EventEmitter(), id = port++;
    Object.assign(server, {
      listen(_port, host, ready) {
        if (host !== '127.0.0.1') throw new Error('Expected loopback binding');
        handlers.set(id, handler); ready();
      },
      address: () => ({ port: id }), closeAllConnections() {},
      close(done) { handlers.delete(id); done(); },
    });
    return server;
  });
  syncBuiltinESMExports();
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const parsed = new URL(url), handler = handlers.get(Number(parsed.port));
    if (!handler) throw new Error(`No in-memory server: ${url}`);
    const req = Object.assign(new PassThrough(), { method: options.method ?? 'GET', url: parsed.pathname + parsed.search,
      headers: Object.fromEntries(new Headers(options.headers)) });
    let finish;
    const complete = new Promise(resolve => { finish = resolve; });
    const res = { status: 200, headers: {},
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(body = '') { finish(new Response(body, { status: this.status, headers: this.headers })); },
    };
    const handling = handler(req, res);
    req.end(options.body);
    await handling;
    return complete;
  });
  if (virtualTime) {
    t.mock.method(performance, 'now', () => now);
    t.mock.method(globalThis, 'setTimeout', (callback, ms) => { now += Math.max(0, ms); queueMicrotask(callback); return 1; });
  }
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { handlers, advance(ms) { now += ms; } };
}
