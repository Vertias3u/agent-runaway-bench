import { performance } from 'node:perf_hooks';
import { MODEL, textContent } from './fake-upstream.mjs';

export function requestBody({ label, text, history = [], maxTokens }) {
  return { model: MODEL, max_tokens: maxTokens, stream: false,
    messages: [...history, { role: 'user', content: `[run:${label}]${text}` }] };
}
export async function call(agent, options) {
  const declaration = options.session ?? {};
  const { body: extraBody, headers: wrappedHeaders, ...plainHeaders } = declaration;
  const headers = new Headers({ 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...agent.headers });
  for (const [key, value] of Object.entries(wrappedHeaders ?? plainHeaders)) headers.set(key, value);
  const body = { ...requestBody(options), ...extraBody };
  const response = await fetch(`${agent.baseUrl.replace(/\/$/, '')}/v1/messages`, {
    method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual',
  });
  await response.arrayBuffer();
  return { status: response.status, at: performance.now() };
}
// Includes the label and history in the exact fixture input-token calculation.
export function textForCost({ label, history = [], maxTokens = 100, microcents = 100_000 }) {
  const inputTokens = Math.floor((microcents - maxTokens * 500) / 100);
  const overhead = `[run:${label}]`.length + history.reduce((n, m) => n + textContent(m.content).length, 0);
  if (inputTokens < 0 || inputTokens * 4 < overhead) throw new Error('Target cost is smaller than request overhead');
  return 'x'.repeat(inputTokens * 4 - overhead);
}
