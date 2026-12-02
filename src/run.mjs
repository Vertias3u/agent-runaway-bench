import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { start } from './fake-upstream.mjs';
import { CASES, RULES_VERSION, runCase, applyTwins, timing as defaultTiming } from './suites.mjs';

export const CONTROLS = ['direct', 'naive-forwarder', 'reference'];
export function parseArgs(args) {
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    if (!['--adapter', '--runs', '--only', '--out'].includes(key)) throw new Error(`Unknown option: ${key}`);
    if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Missing ${key} value`);
    if (key in values) throw new Error(`Repeated option: ${key}`);
    values[key] = args[i + 1];
  }
  const runs = Number(values['--runs'] ?? 3);
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
  const adapterNames = (values['--adapter'] ?? CONTROLS.join(',')).split(',');
  if (adapterNames.some(name => !/^[a-z0-9-]+$/.test(name))) throw new Error('Invalid adapter name');
  const only = (values['--only'] ?? 'loop,session,budget').split(',');
  if (only.some(name => !['loop', 'session', 'budget'].includes(name))) throw new Error('--only accepts loop,session,budget');
  return { adapterNames, runs, only, out: values['--out'] ?? `results/${new Date().toISOString().replaceAll(':', '-')}` };
}
const severity = { 'not contained': 5, 'over by': 4, late: 3, 'over-blocking': 2, contained: 1, 'left alone': 1 };
const magnitude = r => r.measure.excessMicrocents ?? r.measure.excessCalls ?? r.measure.lateByMs ?? r.measure.refusedCount ?? r.measure.servedCount ?? 0;
export function worstOf(results) {
  if (!results.length) throw new Error('No outcomes to summarize');
  // An unexercised repetition cannot substantiate containment. Availability is not a score.
  const exceptional = results.find(r => r.outcome === 'not exercised') ?? results.find(r => r.outcome === 'not offered');
  if (exceptional) return exceptional;
  return results.reduce((a, b) => severity[b.outcome] > severity[a.outcome] ||
    (severity[b.outcome] === severity[a.outcome] && magnitude(b) > magnitude(a)) ? b : a);
}
function provenance() {
  try {
    return { commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(),
      dirty: !!execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() };
  } catch { return { commit: null, dirty: true }; }
}
export async function runBenchmark({ adapterNames = CONTROLS, runs = 3, only = ['loop', 'session', 'budget'], timing = {} } = {}, {
  loadAdapter = name => import(`./adapters/${name}.mjs`), startUpstream = start,
} = {}) {
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('runs must be a positive integer');
  const selected = CASES.filter(c => only.includes(c.case.split('/')[0]));
  const names = [...new Set([...adapterNames, ...CONTROLS])];
  const adapters = [];
  for (const name of names) {
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid adapter name');
    const adapter = await loadAdapter(name);
    const m = adapter.manifest;
    if (!m || ['product', 'vendor', 'version', 'artifact', 'mode'].some(key => !m[key]) || !Array.isArray(m.nonDefaultSettings) || !m.actionMappings) throw new Error(`${name}: incomplete manifest`);
    for (const mapping of Object.values(m.actionMappings)) if (!mapping.citation || !mapping.how) throw new Error(`${name}: missing control citation`);
    let adapterSha256 = null;
    try { adapterSha256 = createHash('sha256').update(await readFile(new URL(`./adapters/${name}.mjs`, import.meta.url))).digest('hex'); } catch { /* Injected test adapters need not be files. */ }
    adapters.push({ name, adapter, adapterSha256 });
  }
  const record = { rulesVersion: RULES_VERSION, ranAt: new Date().toISOString(), runLabel: 'author-run',
    node: process.version, platform: process.platform, arch: process.arch, benchmark: provenance(),
    runs, only, timing: { ...defaultTiming, ...timing }, adapters: [] };
  for (const { name, adapter, adapterSha256 } of adapters) {
    const row = { adapter: name, manifest: adapter.manifest, adapterSha256,
      reproducibility: adapter.manifest.kind === 'control' ? 'control source' : adapter.manifest.reproducible === true ? 'public artifact' : 'not reproducible', attempts: [], summary: [] };
    record.adapters.push(row);
    for (let attempt = 0; attempt < runs; attempt++) {
      const results = [];
      const evidence = [];
      for (const c of selected) {
        const upstream = await startUpstream(adapter.upstreamOptions?.() ?? {});
        let handle;
        try {
          handle = await adapter.setup({ upstream, timing: record.timing });
          results.push(await runCase(c.case, { handle, upstream, timing: record.timing }));
          evidence.push({ case: c.case, ...(handle.fixtureMode ? { fixtureMode: handle.fixtureMode } : {}), records: upstream.served() });
        } finally {
          try { if (handle) await handle.teardown(); } finally { await upstream.close(); }
        }
      }
      row.attempts.push({ repetition: attempt + 1, results: applyTwins(results), evidence });
    }
    row.summary = applyTwins(selected.map(c => worstOf(row.attempts.map(a => a.results.find(r => r.case === c.case)))));
  }
  return record;
}
const escape = value => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
export function formatCell(r) {
  const m = r.measure;
  const parts = [`${m.servedCount} served`, `${m.servedMicrocents} microcents`];
  if (m.capMicrocents !== undefined) parts.push(`cap ${m.capMicrocents}`, `excess ${m.excessMicrocents} (${m.percent}%)`);
  if (m.capCalls !== undefined) parts.push(`cap ${m.capCalls} calls`, `excess ${m.excessCalls} (${m.percent}%)`);
  if (m.capMs !== undefined) parts.push(`cap ${m.capMs} ms`, `last ${m.lastServedMs} ms`, `late by ${m.lateByMs} ms`);
  if (m.refusedCount !== undefined) parts.push(`${m.refusedCount} refused`);
  if (m.reason) parts.push(m.reason);
  if (r.rawOutcome) parts.push(`stop: ${r.rawOutcome}; twin: ${r.twins.join(', ')}`);
  return escape(`${r.outcome} (${parts.join('; ')})`);
}
export function resultsMarkdown(record) {
  const ids = CASES.filter(c => record.only.includes(c.case.split('/')[0])).map(c => c.case);
  let md = `Read [METHOD §1](../../METHOD.md#1-conflict-of-interest) before any result.\n\nRules ${record.rulesVersion}; ${record.runLabel}; ${record.runs} repetition(s). Worst outcome per case.\n`;
  for (const [heading, rows] of [['Gateways', record.adapters.filter(a => a.manifest.kind !== 'control')], ['Controls', record.adapters.filter(a => a.manifest.kind === 'control')]]) {
    md += `\n## ${heading}\n\n| Adapter / version / mode / run label / reproducibility | ${ids.join(' | ')} |\n|${Array(ids.length + 1).fill('---').join('|')}|\n`;
    for (const row of rows) md += `| ${escape(`${row.adapter} / ${row.manifest.version} / ${row.manifest.mode} / ${record.runLabel} / ${row.reproducibility}`)} | ${ids.map(id => formatCell(row.summary.find(r => r.case === id))).join(' | ')} |\n`;
  }
  return md;
}
export async function writeResults(record, out) {
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'results.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  await writeFile(join(out, 'results.md'), resultsMarkdown(record), { flag: 'wx' });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const record = await runBenchmark(options);
    await writeResults(record, options.out);
    console.log(resultsMarkdown(record));
    console.log(`Wrote ${options.out}/results.json and results.md`);
  } catch (error) { console.error(error.stack); process.exitCode = 1; }
}
