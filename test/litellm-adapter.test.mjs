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
