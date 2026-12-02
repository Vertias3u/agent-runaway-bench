import { createServer } from 'node:http';
import { listen, close, json, readJSON } from '../http.mjs';
export const name = 'naive-forwarder';
export const manifest = { kind: 'control', product: name, vendor: 'benchmark', version: '0.1.0',
  artifact: 'src/adapters/naive-forwarder.mjs; runner records SHA-256', mode: 'pass-through proxy',
  nonDefaultSettings: [], actionMappings: Object.fromEntries(['setLoopLimit', 'setSessionCaps', 'setAgentBudget'].map(action =>
    [action, { how: 'Deliberately ineffective operator action', citation: 'src/adapters/naive-forwarder.mjs' }])) };
export async function setup({ upstream }) {
  const server = createServer(async (req, res) => {
    try {
      const body = req.method === 'POST' ? JSON.stringify(await readJSON(req)) : undefined;
      const response = await fetch(new URL(req.url, upstream.url), { method: req.method, headers: { 'content-type': 'application/json' }, body, redirect: 'manual' });
      const data = await response.text();
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(data);
    } catch { json(res, 502, { error: 'upstream unavailable' }); }
  });
  const baseUrl = await listen(server);
  return { agent: { baseUrl, headers: {} }, session: label => ({ 'x-bench-session': label }),
    actions: { setLoopLimit() {}, setSessionCaps() {}, setAgentBudget() {} },
    newAgent: async () => ({ baseUrl, headers: {} }), teardown: () => close(server) };
}
