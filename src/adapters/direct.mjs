export const name = 'direct';
export const manifest = { kind: 'control', product: name, vendor: 'benchmark', version: '0.1.0',
  artifact: 'src/adapters/direct.mjs; runner records SHA-256', mode: 'direct upstream',
  nonDefaultSettings: [], actionMappings: {} };
export async function setup({ upstream }) {
  const agent = { baseUrl: upstream.url, headers: {} };
  return { agent, session: () => null, actions: {}, newAgent: async () => ({ ...agent }), teardown: async () => {} };
}
