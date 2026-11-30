#!/usr/bin/env node
// Performance gate before release (RT-1172), run locally (pre-push hook / `pnpm perf:gate`; no GitHub Actions).
//   node scripts/perf-gate.mjs --check-config                    every project of perf/budgets.json has valid thresholds
//   node scripts/perf-gate.mjs --project ID [--measure FILE]     compare a measurement ({p95_ms, bundle_gz_kb, slow_query_ms})
//        [--version V] [--file-rt]                               with the budget; without FILE runs the project's measure_cmd
//   node scripts/perf-gate.mjs --simulate-breach ID              feed 150% of every budget: must exit 1 (proves the block)
// Exit 0 within budget, 1 breach or error. --file-rt (needs RT_INGEST_TOKEN) files one RT per (project, version) on a breach.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hubUrl } from './hubUrl.mjs';
import { breachReport, evaluate, METRICS, validateBudgets } from './perfGateCore.mjs';

const log = (event, fields = {}) => console.info(JSON.stringify({ event, ...fields }));
const die = (message) => { console.error(JSON.stringify({ event: 'perf_gate_error', reason: message })); process.exit(1); };

export const loadBudgets = (path = 'perf/budgets.json') => JSON.parse(readFileSync(path, 'utf8'));

export function simulateBreach(budget) {
  return Object.fromEntries(METRICS.flatMap(({ key }) => (budget[key] == null ? [] : [[key, Math.round(budget[key] * 1.5 * 10) / 10]])));
}

async function fileRt(projectId, version, breaches) {
  const token = process.env.RT_INGEST_TOKEN?.trim();
  if (!token) { log('perf_rt_skipped', { reason: 'RT_INGEST_TOKEN not set' }); return; }
  const res = await fetch(`${hubUrl()}/api/ingest/perf-breach`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(breachReport(projectId, version, breaches)),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`hub ingest HTTP ${res.status}: ${text.slice(0, 300)}`);
  log('perf_rt_filed', JSON.parse(text));
}

async function main(argv) {
  const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const budgets = loadBudgets();
  const problems = validateBudgets(budgets);
  if (problems.length) die(problems.join('; '));
  if (argv.includes('--check-config')) {
    log('perf_config_ok', { projects: Object.keys(budgets.projects).length });
    return 0;
  }
  const simulate = opt('simulate-breach');
  const id = simulate ?? opt('project');
  const budget = id ? budgets.projects[id] : undefined;
  if (!budget) die(`--project must be one of: ${Object.keys(budgets.projects).join(', ')}`);
  let measured;
  if (simulate) measured = simulateBreach(budget);
  else if (opt('measure')) measured = JSON.parse(readFileSync(opt('measure'), 'utf8'));
  else if (budget.measure_cmd) {
    const [cmd, ...cmdArgs] = budget.measure_cmd.split(' ');
    const res = spawnSync(cmd, cmdArgs, { encoding: 'utf8' });
    if (res.status !== 0) die(`measure_cmd failed: ${String(res.stderr).slice(-300)}`);
    measured = JSON.parse(res.stdout);
  } else die(`${id} has no measure_cmd; pass --measure FILE`);
  const breaches = evaluate(budget, measured);
  log(breaches.length ? 'perf_gate_blocked' : 'perf_gate_ok', { project: id, measured, breaches: breaches.map((b) => b.reason) });
  if (breaches.length && !simulate && argv.includes('--file-rt')) await fileRt(id, opt('version') ?? 'unversioned', breaches);
  return breaches.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => die(String(e?.message ?? e)));
}
