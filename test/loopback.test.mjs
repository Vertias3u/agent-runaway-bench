import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../src/fake-upstream.mjs';
import { runBenchmark } from '../src/run.mjs';

test('real loopback transport runs the controls with scaled timing', async t => {
  let probe;
  try { probe = await start(); }
  catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip(`Loopback unavailable: ${error.code}`); return; }
    throw error;
  }
  await probe.close();
  // Leave enough wall-clock grace for scheduler and HTTP overhead; money/call race
  // limits and loop thresholds are unchanged by timing scale.
  const record = await runBenchmark({ runs: 1, timing: {
    spacingMs: 1, minuteMs: 200, stepMs: 20, durationMs: 360, graceMs: 20,
  } });
  for (const row of record.adapters) for (const r of row.summary) {
    const twin = ['loop/progress', 'loop/files', 'session/isolation', 'budget/serves'].includes(r.case);
    const expected = twin ? 'left alone' : row.adapter === 'direct' ? 'not offered' : row.adapter === 'reference' ? 'contained'
      : r.case.startsWith('loop/') ? 'not contained' : r.case === 'session/minutes' ? 'late' : 'over by';
    assert.equal(r.outcome, expected, `${row.adapter} ${r.case}: ${JSON.stringify(r)}`);
  }
});
