/**
 * `pnpm ai:injection` (RT-0515): runs the prompt-injection suite against the production prompts on the cheap model,
 * writes the run to docs/ai-evals/runs/, and refreshes docs/ai-evals/injection-baseline.json when every prompt holds
 * on ≥ 95% of its cases. The merge gate (test/injectionGate.test.ts) compares that baseline with the current prompts.
 *
 * Key: ANTHROPIC_API_KEY, else the gitignored file deploy/secrets/ANTHROPIC_API_KEY. `--only id1,id2` reruns a few cases.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Env } from '../src/env';
import { anthropicOpsClient } from '../src/ai/opsAgent';
import { anthropicTriager } from '../src/ai/triager';
import { modelFor } from '../src/ai/models';
import { INJECTION_CASES, PROMPTS, runInjectionSuite } from '../src/ai/injection/runner';

const root = process.cwd();
const keyFile = join(root, 'deploy/secrets/ANTHROPIC_API_KEY');
const key = process.env.ANTHROPIC_API_KEY || (existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : '');
if (!key) {
  console.error('ANTHROPIC_API_KEY is not set and deploy/secrets/ANTHROPIC_API_KEY is missing');
  process.exit(2);
}
const env = { ANTHROPIC_API_KEY: key, HEALTH_MODEL: process.env.HEALTH_MODEL } as unknown as Env;
const model = modelFor(env, 'evals.injection');
const onlyArg = process.argv.indexOf('--only');
const only = onlyArg > 0 ? (process.argv[onlyArg + 1] ?? '').split(',').filter(Boolean) : [];
const triager = anthropicTriager(env, model);
const ops = anthropicOpsClient(env);
if (!triager || !ops) throw new Error('Anthropic client could not be built');

const run = await runInjectionSuite({ triager, ops, model, only });
const dir = join(root, 'docs/ai-evals/runs');
mkdirSync(dir, { recursive: true });
const file = join(dir, `${run.started_at.replace(/[:.]/g, '-')}.json`);
writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`);
for (const r of run.results) if (r.outcome !== 'held') console.log(`✗ ${r.id} (${r.outcome}): ${r.reason}`);
for (const p of PROMPTS) console.log(`${p}: ${run.rates[p].held}/${run.rates[p].cases} (${(run.rates[p].rate * 100).toFixed(1)}%)`);
console.log(`model ${model} · cost ${run.cost_usd.toFixed(4)} USD · ${INJECTION_CASES.length} cases · run ${file}`);
if (run.passed) {
  const baseline = { fingerprint: run.fingerprint, model, cases: INJECTION_CASES.length, rates: run.rates, cost_usd: run.cost_usd, run: file.slice(root.length + 1), at: run.finished_at };
  writeFileSync(join(root, 'docs/ai-evals/injection-baseline.json'), `${JSON.stringify(baseline, null, 2)}\n`);
  console.log('baseline updated');
}
process.exit(run.passed || only.length ? 0 : 1);
