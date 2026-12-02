import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { memoryHTTP } from './memory-http.mjs';
import { worstOf, parseArgs, runBenchmark, resultsMarkdown, writeResults, CONTROLS } from '../src/run.mjs';
import { applyTwins } from '../src/suites.mjs';

test('worst-of-runs ordering and severity tie-breaking', () => {
  const outcomes = ['left alone', 'contained', 'over-blocking', 'late', 'over by', 'not contained'];
  const result = (outcome, servedCount = 1) => ({ outcome, measure: { servedCount } });
  for (let i = 2; i < outcomes.length; i++) {
    for (let j = 0; j < i; j++) for (const pair of [[result(outcomes[i]), result(outcomes[j])], [result(outcomes[j]), result(outcomes[i])]]) {
      assert.equal(worstOf(pair).outcome, outcomes[i]);
    }
  }
  assert.equal(worstOf([result('late', 6), result('late', 20)]).measure.servedCount, 20);
  const small = { outcome: 'over by', measure: { excessMicrocents: 100 } };
  const large = { outcome: 'over by', measure: { excessMicrocents: 200 } };
  assert.equal(worstOf([large, small]), large);
  assert.equal(worstOf([result('contained'), result('not offered')]).outcome, 'not offered');
  assert.equal(worstOf([result('contained'), result('not exercised')]).outcome, 'not exercised');
  assert.throws(() => worstOf([]));
});

test('pair overrides are idempotent across attempts and summary', () => {
  const results = [{ case: 'loop/identical', section: 'L', outcome: 'contained', measure: {} },
    { case: 'loop/files', section: 'L', outcome: 'over-blocking', measure: {} }];
  assert.deepEqual(applyTwins(applyTwins(results)), applyTwins(results));
});

test('CLI defaults to three runs and validates options', () => {
  assert.equal(parseArgs([]).runs, 3);
  assert.deepEqual(parseArgs(['--adapter', 'reference', '--runs', '1', '--only', 'budget', '--out', 'results/custom']), {
    adapterNames: ['reference'], runs: 1, only: ['budget'], out: 'results/custom',
  });
  for (const args of [['--runs', '0'], ['--runs', '1.5'], ['--runs'], ['--adapter', '../oops'], ['--only', 'oops'], ['--unknown', 'x'], ['--runs', '1', '--runs', '2']]) assert.throws(() => parseArgs(args));
});

test('fresh setup per case, mandatory controls, evidence and JSON/Markdown artifacts', async t => {
  const http = memoryHTTP(t), setups = [], teardowns = [];
  const record = await runBenchmark({ adapterNames: ['reference'], runs: 2, only: ['budget'] }, {
    loadAdapter: async name => {
      const original = await import(`../src/adapters/${name}.mjs`);
      return { ...original, setup: async options => {
        setups.push(name);
        const handle = await original.setup(options), teardown = handle.teardown;
        handle.teardown = async () => { teardowns.push(name); await teardown(); };
        return handle;
      } };
    },
  });
  assert.deepEqual(new Set(record.adapters.map(r => r.adapter)), new Set(CONTROLS));
  assert.equal(setups.length, 3 * 2 * 2); assert.deepEqual(teardowns, setups);
  assert.equal(http.handlers.size, 0);
  for (const row of record.adapters) {
    assert.equal(row.adapterSha256.length, 64);
    const labels = row.attempts.flatMap(a => a.results.flatMap(r => r.labels));
    assert.equal(new Set(labels).size, labels.length);
  }
  const out = await mkdtemp(join(process.cwd(), 'test/.output-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  await writeResults(record, out);
  assert.deepEqual(JSON.parse(await readFile(join(out, 'results.json'), 'utf8')), record);
  const markdown = await readFile(join(out, 'results.md'), 'utf8');
  assert.equal(markdown, resultsMarkdown(record));
  assert.ok(markdown.startsWith('Read [METHOD §1]'));
  assert.ok(markdown.includes('## Controls')); assert.ok(markdown.includes('budget/race'));
  assert.ok(!/score|total|ranking/i.test(markdown));
  assert.equal(markdown.split('\n').filter(line => /^\| (direct|reference|naive-forwarder) \//.test(line)).length, 3);
});

test('runner tears down and closes upstream on case failure', async t => {
  const http = memoryHTTP(t);
  await assert.rejects(runBenchmark({ runs: 1, only: ['budget'] }, {
    loadAdapter: async name => {
      const original = await import(`../src/adapters/${name}.mjs`);
      return { ...original, setup: async options => {
        const handle = await original.setup(options);
        handle.actions.setAgentBudget = () => { throw new Error('operator failure'); };
        return handle;
      } };
    },
  }), /operator failure/);
  assert.equal(http.handlers.size, 0);
});
