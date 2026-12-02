import { createServer } from 'node:http';
import { createServer as createTLSServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { listen, close, json, readJSON } from './http.mjs';

export const MODEL = 'claude-haiku-4-5';
export const MICROCENTS_PER_CENT = 1_000_000;
export function textContent(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('') : '';
}
export function lastUserText(body) {
  return textContent(body.messages?.findLast(m => m.role === 'user')?.content);
}
export function usageFor(body) {
  const chars = (body.messages ?? []).reduce((n, m) => n + textContent(m.content).length, 0);
  const input_tokens = Math.ceil(chars / 4), output_tokens = body.max_tokens;
  return { input_tokens, output_tokens, microcents: input_tokens * 100 + output_tokens * 500 };
}
export function recordFor(body, at = performance.now()) {
  return { at, label: /^\[run:([^\]]+)\]/.exec(lastUserText(body))?.[1] ?? null,
    model: body.model, ...usageFor(body) };
}
export async function start({ tlsDir, port = 0 } = {}) {
  let records = [];
  const handler = async (req, res) => {
    const at = performance.now();
    try {
      if (req.method === 'GET' && req.url === '/v1/models') {
        return json(res, 200, { data: [{ id: MODEL, type: 'model', display_name: 'Fixture Haiku', created_at: '2026-11-21T00:00:00Z' }], has_more: false, first_id: MODEL, last_id: MODEL });
      }
      if (req.method !== 'POST' || req.url !== '/v1/messages') return json(res, 404, { error: 'not found' });
      const body = await readJSON(req);
      if (!Array.isArray(body.messages) || !Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1 || typeof body.model !== 'string' || body.stream === true) {
        return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'Expected non-streaming Messages request' } });
      }
      const record = recordFor(body, at);
      records.push(record);
      json(res, 200, { id: `msg_fixture_${records.length}`, type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'max_tokens', stop_sequence: null,
        usage: { input_tokens: record.input_tokens, output_tokens: record.output_tokens } });
    } catch (error) {
      json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: error.message } });
    }
  };
  const server = tlsDir ? createTLSServer({ key: await readFile(join(tlsDir, 'leaf.key')), cert: await readFile(join(tlsDir, 'leaf.pem')) }, handler) : createServer(handler);
  const url = await listen(server, { port, protocol: tlsDir ? 'https' : 'http' });
  return { url, priced: !!tlsDir, tlsDir, port: server.address().port, served: label => records.filter(r => label === undefined || r.label === label).map(r => ({ ...r })),
    reset() { records = []; }, close: () => close(server) };
}
export const startFakeUpstream = start;
