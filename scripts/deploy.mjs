#!/usr/bin/env node
// Deploy with signed provenance (RT-0517, ADR 0075). `pnpm run deploy`:
//   1. refuses a dirty tree (provenance must name a commit that really is what ships; --allow-dirty overrides),
//   2. refuses AI prompt/rule changes the golden set has not passed (scripts/golden-gate.mjs, RT-0521; no override),
//      refuses a remote D1 that lacks a migration of migrations/ (scripts/migration-gate.mjs, RT-0728; no override:
//      run `pnpm db:migrate` first), runs the test suite (any failure stops), pnpm audit (critical/high stop;
//      --allow-audit overrides),
//   3. builds the web app and checks its budget, writes a CycloneDX SBOM of the runtime dependencies,
//   4. blue-green (RT-1360, ADR 0153): `wrangler versions upload --outdir .provenance/worker` puts the new version beside the
//      one serving, `wrangler versions deploy new@10% old@90%` splits traffic, scripts/canary.mjs --pin watches the new version
//      through the version-override header for 5 minutes (a breach rolls 100% back to the old one), then new@100% and
//      `wrangler triggers deploy`; it takes the Worker version id and the sha256 of the bundle. --full-deploy keeps the
//      one-step `wrangler deploy` for a Durable Object class change, which versions upload refuses,
//   5. sends it all to the hub (/api/ingest/deploy-evidence), which signs a SLSA v1 provenance Statement, keeps it and
//      the SBOM in R2 and links it to the requests the commits since the previous signed deploy name.
// If step 5 fails the deploy stands; `node scripts/deploy.mjs --evidence-only` resends .provenance/evidence.json.
//   6. canary (RT-1175, ADR 0142): scripts/canary.mjs watches /healthz for 15 minutes and rolls the Worker back to the previous
//      version, filing an incident, when the SLO breaks (exit 2). Fly apps run the same script with --target fly.
// Flags: --request RT-0517 (link a request outright, repeatable), --allow-dirty, --allow-audit, --evidence-only,
//   --no-canary (skip the gradual watch and step 6; only for a first deploy or an emergency), --canary-minutes N,
//   --full-deploy, --gradual-percent N (default 10), --gradual-minutes N (overrides the window of the risk class).
// RT-1530 (fast release): the change since the version serving is classified (scripts/riskClass.mjs). Standard (a small code
//   change with no risky hint, owner 29/11) gets the light windows but always runs the tests. Light (docs/tests only) =
//   90 s at 10% + 3 min after promotion, both ending early at 20 healthy samples, and tests are skipped when the tracked-file hash
//   equals the last passing run. Risky (anything else, unknown, a migration, --full-deploy, no usable base) keeps 5 + 15 minutes and
//   always runs the tests. Stale golden set -> pnpm eval:golden runs here; pending D1 migrations -> checked and applied here.
//   Tests, the three tsc passes, audit, SBOM and the build->budget->upload chain run in parallel.
//   --plan prints { risk, reasons, windows, willSkipTests } and exits (--base <sha> names the base); --risk=risky forces risky.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { gradualSpecs, needsFullDeploy, parseUploadedVersion, stableWorkerVersion } from './bluegreenCore.mjs';
import { hubUrl } from './hubUrl.mjs';
import { checkGate } from './golden-gate.mjs';
import { checkMigrations } from './migration-gate.mjs';
import { migrationSafety } from './migrationAuto.mjs';
import { preflight, runParallel } from './parallel.mjs';
import { changesSince, classifyChange, linesSince } from './riskClass.mjs';
import { canSkipTests, readLastPass, treeHash, writeLastPass } from './testSkip.mjs';
import { watchPlan } from './watchPlan.mjs';

const OUT = '.provenance';
const KEEP = 'last-pass.json';
const EVIDENCE = join(OUT, 'evidence.json');
const PROJECT_ID = 'request-tracking';
/** The hub: env RT_URL, else PUBLIC_URL of the wrangler.jsonc this deploy rendered from the overlay (RT-1541). */
const rtUrl = () => { try { return hubUrl(); } catch (error) { return fail(error.message); } };
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
// Owner 2026-11-29: gates are suspended while the RT optimization runs and return in full on 2026-12-01 (GMT+7).
// --fast skips the test run, the golden failure and the canary, records it in the evidence, and stops working at that date.
const FAST_UNTIL = Date.parse('2026-11-30T17:00:00Z');
const fast = flag('--fast');
const requests = args.flatMap((a, i) => (a === '--request' && args[i + 1] ? [args[i + 1].toUpperCase()] : []));
const numberFlag = (name, fallback) => {
  const i = args.indexOf(name);
  const value = i === -1 ? fallback : Number(args[i + 1]);
  if (!Number.isFinite(value) || value <= 0) fail(`${name} needs a positive number`);
  return value;
};

const log = (event, fields = {}) => console.info(JSON.stringify({ event, ...fields }));
function fail(message) {
  console.error(JSON.stringify({ event: 'deploy_stopped', reason: message }));
  process.exit(1);
}
function run(cmd, cmdArgs, { capture = false, allowFail = false, env = process.env } = {}) {
  const res = spawnSync(cmd, cmdArgs, { env, encoding: 'utf8', stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit', maxBuffer: 256 * 1024 * 1024 });
  if (capture) { process.stderr.write(res.stderr ?? ''); }
  if (res.status !== 0 && !allowFail) fail(`${cmd} ${cmdArgs.join(' ')} exited ${res.status}`);
  return res;
}
/** Async twin of run(): output is buffered and its last lines are printed when the process ends, so parallel stages do not interleave. */
function runAsync(label, cmd, cmdArgs, { env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (error) => resolve({ status: 1, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (status) => {
      process.stderr.write(`--- ${label} (exit ${status}) ---\n${`${stdout}${stderr}`.trim().split('\n').slice(-40).join('\n')}\n`);
      resolve({ status: status ?? 1, stdout, stderr });
    });
  });
}
const out = (cmd, cmdArgs) => spawnSync(cmd, cmdArgs, { encoding: 'utf8' }).stdout.trim();
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function ingestToken() {
  if (process.env.RT_INGEST_TOKEN) return process.env.RT_INGEST_TOKEN.trim();
  // Secrets live in the main checkout only (a worktree has no deploy/secrets).
  const main = dirname(out('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const file = join(main, 'deploy/secrets/RT_INGEST_TOKEN');
  if (!existsSync(file)) fail('RT_INGEST_TOKEN is not set and deploy/secrets/RT_INGEST_TOKEN is missing');
  return readFileSync(file, 'utf8').trim();
}

async function send(body) {
  const res = await fetch(`${rtUrl()}/api/ingest/deploy-evidence`, {
    method: 'POST', headers: { authorization: `Bearer ${ingestToken()}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) fail(`evidence ingest HTTP ${res.status}: ${text.slice(0, 500)} (retry: node scripts/deploy.mjs --evidence-only)`);
  const result = JSON.parse(text);
  log('deploy_evidence_signed', { url: result.url, linked: result.linked });
}

const purl = (name, version) => `pkg:npm/${name.startsWith('@') ? `%40${name.slice(1)}` : name}@${version}`;

/** CycloneDX 1.6 of every runtime package (prod tree, all depths, deduplicated), from the lockfile-resolved install. */
function sbom(commit) {
  const tree = JSON.parse(out('pnpm', ['list', '--prod', '--depth', 'Infinity', '--json']));
  const seen = new Map();
  const walk = (deps) => {
    for (const [name, dep] of Object.entries(deps ?? {})) {
      if (!dep.version || dep.version.startsWith('link:')) continue;
      const ref = purl(name, dep.version);
      if (!seen.has(ref)) {
        seen.set(ref, { type: 'library', 'bom-ref': ref, name, version: dep.version, purl: ref, scope: 'required',
          ...(dep.resolved ? { externalReferences: [{ type: 'distribution', url: dep.resolved }] } : {}) });
      }
      walk(dep.dependencies);
    }
  };
  for (const root of tree) walk(root.dependencies);
  return {
    bomFormat: 'CycloneDX', specVersion: '1.6', serialNumber: `urn:uuid:${randomUUID()}`, version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: { components: [{ type: 'application', name: 'rt-deploy', version: '1' }] },
      component: { type: 'application', 'bom-ref': 'request-tracking', name: 'request-tracking', version: commit },
    },
    components: [...seen.values()].sort((a, b) => a.purl.localeCompare(b.purl)),
  };
}

async function auditCounts() {
  const res = await runAsync('audit', 'pnpm', ['audit', '--json']);
  const v = JSON.parse(res.stdout || '{}').metadata?.vulnerabilities;
  if (!v) throw new Error('pnpm audit gave no vulnerability counts');
  return { critical: v.critical ?? 0, high: v.high ?? 0, moderate: v.moderate ?? 0, low: v.low ?? 0 };
}

async function testCounts() {
  const file = join(OUT, 'tests.json');
  await runAsync('tests', 'pnpm', ['exec', 'vitest', 'run', '--reporter=dot', '--reporter=json', `--outputFile.json=${file}`]);
  const r = JSON.parse(readFileSync(file, 'utf8'));
  const tests = { command: 'pnpm exec vitest run', passed: r.numPassedTests, failed: r.numFailedTests, skipped: r.numPendingTests + (r.numTodoTests ?? 0) };
  if (tests.failed > 0 || !r.success) throw new Error(`tests failed: ${tests.failed} of ${r.numTotalTests}`);
  return tests;
}

/** sha256 of the Worker bundle wrangler uploaded: the main module in --outdir. */
function workerDigest(dir) {
  const files = readdirSync(dir).filter((f) => /\.(m?js)$/.test(f)).map((f) => ({ f, size: statSync(join(dir, f)).size }));
  if (files.length === 0) fail('wrangler wrote no bundle into --outdir');
  const main = files.find((x) => x.f === 'index.js') ?? files.sort((a, b) => b.size - a.size)[0];
  return sha256(readFileSync(join(dir, main.f)));
}

/** One-step `wrangler deploy` (--full-deploy): the only way to ship a Durable Object class added, renamed or deleted. */
function fullDeploy() {
  const deploy = run('pnpm', ['exec', 'wrangler', 'deploy', '--outdir', join(OUT, 'worker')], { capture: true });
  process.stdout.write(deploy.stdout);
  const versionId = /Current Version ID:\s*([0-9a-f-]{36})/i.exec(deploy.stdout)?.[1] ?? '';
  if (!versionId) log('deploy_version_unknown', { hint: 'wrangler output had no "Current Version ID"' });
  return { versionId, previous: '' };
}

/** The version serving 100% and the commit it was built from (its upload message starts with the 12-char sha), or null. */
function servingBase() {
  const stable = stableWorkerVersion(JSON.parse(run('pnpm', ['exec', 'wrangler', 'deployments', 'list', '--json'], { capture: true }).stdout));
  if (!stable.version) return { stable, base: null };
  try {
    const list = JSON.parse(run('pnpm', ['exec', 'wrangler', 'versions', 'list', '--json'], { capture: true, allowFail: true }).stdout || '[]');
    const entry = list.find((v) => v.id === stable.version);
    const sha = /^([0-9a-f]{12})\b/.exec(entry?.annotations?.['workers/message'] ?? '')?.[1];
    if (sha && spawnSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD']).status === 0) return { stable, base: sha };
  } catch (error) {
    log('base_unknown', { reason: String(error) });
  }
  return { stable, base: null };
}

/** Risk of this deploy: light only when a usable base exists and every changed path is on the allowlist. */
function assess(base) {
  if (flag('--full-deploy')) return { risk: 'risky', reasons: ['--full-deploy'] };
  if (args.includes('--risk=risky')) return { risk: 'risky', reasons: ['--risk=risky'] };
  if (!base) return { risk: 'risky', reasons: ['no usable base commit: serving version unknown or not an ancestor'] };
  let lines = null;
  try { lines = linesSince(base); } catch (error) { log('lines_unknown', { reason: String(error) }); }
  return classifyChange(changesSince(base), lines);
}

/** wrangler versions upload; the chain build -> budget -> upload of the parallel stage. */
async function uploadVersion(commit, stableVersion) {
  const message = `${commit.slice(0, 12)} ${out('git', ['log', '-1', '--format=%s'])}`.slice(0, 100);
  const upload = await runAsync('upload', 'pnpm', ['exec', 'wrangler', 'versions', 'upload', '--outdir', join(OUT, 'worker'), '--message', message]);
  if (upload.status !== 0) {
    throw new Error(needsFullDeploy(`${upload.stdout}${upload.stderr}`)
      ? 'versions upload refused a Durable Object class change: ship this one with pnpm run deploy -- --full-deploy (ADR 0153)'
      : `wrangler versions upload exited ${upload.status}`);
  }
  const versionId = parseUploadedVersion(upload.stdout);
  if (!versionId) throw new Error('wrangler versions upload printed no "Worker Version ID"');
  return { versionId, message, stable: stableVersion };
}

/** One watch window. Exit 3 = healthy but too few samples for the early stop: the caller reruns it as risky. */
function watch(plan, versionId, previous, { pin, minutes, ending }) {
  const res = run('node', ['scripts/canary.mjs', '--target', 'worker', ...(pin ? ['--pin'] : []), '--version', versionId, ...(previous ? ['--previous', previous] : []),
    '--url', `${rtUrl()}/healthz`, '--minutes', String(minutes), '--interval', String(pin ? plan.intervalSeconds : plan.postIntervalSeconds),
    ...(plan.earlyStopSamples ? ['--early-stop', String(plan.earlyStopSamples)] : [])], { allowFail: true, env: { ...process.env, RT_INGEST_TOKEN: ingestToken() } });
  log('watch_window', { versionId, ending, pin, minutes, exit: res.status });
  return res.status;
}

/** Blue-green (RT-1360): split, watch, promote. A light window that ends without enough samples reruns as the risky window. */
function gradualPromote(upload, plan, risky) {
  const { versionId, message, stable } = upload;
  const backOut = (why) => {
    const res = run('pnpm', ['exec', 'wrangler', 'rollback', stable, '--message', why.slice(0, 100), '--yes'], { allowFail: true });
    if (res.status !== 0) log('gradual_backout_failed', { to: stable, exit: res.status, hint: `run wrangler rollback ${stable} by hand` });
  };
  if (flag('--no-canary')) log('gradual_watch_skipped', { reason: '--no-canary' });
  else {
    const percent = numberFlag('--gradual-percent', 10);
    const minutes = args.includes('--gradual-minutes') ? numberFlag('--gradual-minutes', 5) : plan.gradualSeconds / 60;
    run('pnpm', ['exec', 'wrangler', 'versions', 'deploy', ...gradualSpecs(versionId, stable, percent), '--message', message, '--yes']);
    log('gradual_split', { new_version: versionId, old_version: stable, percent, minutes });
    let status = watch(plan, versionId, stable, { pin: true, minutes, ending: 'gradual' });
    if (status === 3) status = watch(risky, versionId, stable, { pin: true, minutes: risky.gradualSeconds / 60, ending: 'gradual-risky-rerun' });
    if (status === 2) fail(`the new version breached the SLO at ${percent}% and the canary put 100% back on ${stable}`);
    if (status !== 0) {
      backOut(`gradual watch error (exit ${status})`);
      fail(`gradual watch failed (exit ${status}); 100% was sent back to ${stable}`);
    }
  }
  const promote = run('pnpm', ['exec', 'wrangler', 'versions', 'deploy', `${versionId}@100%`, '--message', message, '--yes'], { allowFail: true });
  if (promote.status !== 0) {
    backOut('promotion to 100% failed');
    fail(`wrangler versions deploy ${versionId}@100% exited ${promote.status}; 100% was sent back to ${stable}`);
  }
  // versions upload leaves routes and cron triggers alone; apply wrangler.jsonc's now that the new version serves everything.
  run('pnpm', ['exec', 'wrangler', 'triggers', 'deploy']);
  log('gradual_promoted', { version: versionId, previous: stable });
  return { versionId, previous: stable };
}

async function main() {
  const t0 = Date.now();
  if (flag('--evidence-only')) {
    if (!existsSync(EVIDENCE)) fail(`${EVIDENCE} not found: nothing to resend`);
    return send(JSON.parse(readFileSync(EVIDENCE, 'utf8')));
  }
  const planOnly = flag('--plan');
  // RT-1541: wrangler.jsonc is rendered from the committed template and this deployment's private overlay; a real
  // deploy never runs on the template alone.
  run('node', ['scripts/wrangler-config.mjs', ...(planOnly ? [] : ['--require-overlay'])]);
  const dirty = out('git', ['status', '--porcelain']) !== '';
  if (dirty && !flag('--allow-dirty')) fail('working tree has uncommitted changes; commit first or pass --allow-dirty');
  const missing = preflight(process.env, existsSync, () => existsSync(join(dirname(out('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'])), 'deploy/secrets/RT_INGEST_TOKEN')));
  if (missing.length > 0 && !planOnly) fail(`preflight: missing ${missing.join(', ')}`);

  const explicitBase = args[args.indexOf('--base') + 1];
  const serving = planOnly && args.includes('--base') ? { stable: { version: null }, base: explicitBase } : servingBase();
  let { risk, reasons } = assess(serving.base);
  const commit = out('git', ['rev-parse', 'HEAD']);
  const hash = treeHash();
  const last = readLastPass(join(OUT, KEEP));
  const windows = { light: watchPlan('light'), risky: watchPlan('risky') };
  if (planOnly) {
    console.info(JSON.stringify({ risk, reasons, windows: windows[risk], willSkipTests: canSkipTests(risk, hash, last) }));
    return;
  }

  if (fast && Date.now() >= FAST_UNTIL) fail('--fast ended on 2026-12-01: the full gates apply again');
  if (fast) log('gates_skipped', { flags: ['--fast'], skipped: ['tests', 'golden failure', 'canary'], until: '2026-12-01 (GMT+7)' });
  mkdirSync(OUT, { recursive: true });
  for (const f of readdirSync(OUT)) if (f !== KEEP) rmSync(join(OUT, f), { recursive: true, force: true });
  const startedAt = new Date().toISOString();

  // RT-0521: a prompt, rule, schema or model-routing change of a golden-set role ships only after a passing run.
  // A stale gate runs pnpm eval:golden inside the parallel stage (beside tests and build, owner 29/11): nothing goes
  // live before it passes, since traffic moves only after the stage.
  const golden = checkGate();
  if (golden.ok) log('golden_gate_ok', { fingerprint: golden.current, reason: golden.reason });
  else log('golden_gate_stale', { reason: golden.reason, action: 'pnpm eval:golden (parallel stage)' });
  // RT-0728: the Worker ships only onto a remote D1 that has every migration; pending ones are checked and applied here (RT-1530).
  let migrations = checkMigrations();
  if (!migrations.ok && migrations.pending?.length) {
    const safety = migrationSafety(migrations.pending);
    if (!safety.ok) fail(`migrations are not safe to apply unattended: ${safety.problems.join('; ')}`);
    risk = 'risky';
    reasons = [...reasons, `migrations pending: ${migrations.pending.join(', ')}`];
    run('pnpm', ['db:migrate']);
    migrations = checkMigrations();
  }
  if (!migrations.ok) fail(`migration gate: ${migrations.reason}`);
  log('migration_gate_ok', { reason: migrations.reason });

  const plan = watchPlan(risk);
  const skip = canSkipTests(risk, hash, last) && last?.tests != null;
  log('deploy_plan', { risk, reasons, windows: plan, tests_skipped: skip });
  const full = flag('--full-deploy');
  const tasks = {
    tests: async () => {
      if (skip) return { ok: true, detail: `skipped: tree hash ${hash.slice(0, 12)} passed at ${last.at}` };
      if (fast) return { ok: true, detail: 'skipped: --fast' };
      body.tests = await testCounts();
      return { ok: true };
    },
    tsc: async () => {
      const passes = await Promise.all([[], ['-p', 'web'], ['-p', 'e2e']].map((a, i) => runAsync(`tsc${i}`, 'pnpm', ['exec', 'tsc', '--noEmit', ...a])));
      return { ok: passes.every((p) => p.status === 0), detail: passes.map((p) => p.status).join(',') };
    },
    audit: async () => {
      body.audit = await auditCounts();
      const bad = (body.audit.critical > 0 || body.audit.high > 0) && !flag('--allow-audit');
      return { ok: !bad, detail: bad ? `${body.audit.critical} critical, ${body.audit.high} high` : undefined };
    },
    sbom: async () => { body.sbom = sbom(commit); return { ok: true }; },
    ...(golden.ok ? {} : { golden: async () => {
      if (fast) return { ok: true, detail: 'skipped: --fast (golden gate stale)' };
      if ((await runAsync('golden', 'pnpm', ['eval:golden'])).status !== 0) return { ok: false, detail: 'pnpm eval:golden failed' };
      const again = checkGate();
      if (!again.ok) return { ok: false, detail: `golden gate still failing: ${again.reason}` };
      log('golden_gate_refreshed', { fingerprint: again.current, note: 'eval/golden-pass.json changed: it needs a chore PR after this deploy' });
      return { ok: true };
    } }),
    // build:web renders the hub origin into web/dist (scripts/render-public.mjs); --check refuses a placeholder left there.
    ...(full ? { build: async () => ({ ok: (await runAsync('build', 'pnpm', ['build:web'])).status === 0 && (await runAsync('rendered', 'node', ['scripts/render-public.mjs', '--check'])).status === 0 && (await runAsync('budget', 'node', ['scripts/budget.mjs'])).status === 0 }) }
      : { chain: async () => {
        if ((await runAsync('build', 'pnpm', ['build:web'])).status !== 0) return { ok: false, detail: 'build:web failed' };
        if ((await runAsync('rendered', 'node', ['scripts/render-public.mjs', '--check'])).status !== 0) return { ok: false, detail: 'a __RT_PUBLIC_URL__ placeholder is left in web/dist' };
        if ((await runAsync('budget', 'node', ['scripts/budget.mjs'])).status !== 0) return { ok: false, detail: 'budget failed' };
        upload = await uploadVersion(commit, serving.stable.version);
        return { ok: true };
      } }),
  };
  const body = /** @type {any} */ ({});
  let upload = null;
  if (!full && !serving.stable.version) fail(`gradual deploy: ${serving.stable.reason ?? 'no stable version'}`);
  const stage = await runParallel(tasks);
  log('stage_timings', stage.results);
  if (!stage.ok) fail(`pre-deploy stage failed: ${Object.entries(stage.results).filter(([, r]) => !r.ok).map(([n, r]) => `${n}${r.detail ? ` (${r.detail})` : ''}`).join(', ')}`);
  const tests = skip ? { ...last.tests } : (body.tests ?? last?.tests ?? {});
  const testsNote = skip ? `skipped: tree hash ${hash.slice(0, 12)} passed at ${last.at}` : fast ? 'skipped: --fast (gates suspended until 2026-12-01)' : tests.command;
  if (!fast) writeLastPass(hash, join(OUT, KEEP), body.tests ?? last?.tests);
  const bom = JSON.stringify(body.sbom);
  writeFileSync(join(OUT, 'sbom.cdx.json'), bom);

  const stageEnd = Date.now();
  const { versionId, previous } = full ? fullDeploy() : gradualPromote(upload, plan, watchPlan('risky'));

  const evidence = {
    project_id: PROJECT_ID,
    repository: out('git', ['remote', 'get-url', 'origin']).replace(/\.git$/, ''),
    commit_sha: commit, dirty,
    worker: { name: 'request-tracking', version_id: versionId, sha256: workerDigest(join(OUT, 'worker')) },
    build: {
      command: `pnpm run deploy [risk=${risk}; gradual ${plan.gradualSeconds}s, post ${plan.postMinutes}m]`.slice(0, 500),
      builder: (process.env.RT_BUILDER ?? hostname()).toLowerCase().replace(/\.local$/, '').replace(/[^a-z0-9-]/g, '-').slice(0, 40),
      started_at: startedAt, finished_at: new Date().toISOString(),
      tools: { node: process.version, pnpm: out('pnpm', ['--version']), wrangler: out('pnpm', ['exec', 'wrangler', '--version']) },
    },
    lockfile_sha256: sha256(readFileSync('pnpm-lock.yaml')),
    // The served file: web/dist holds it with the hub origin rendered in (the committed one carries the placeholder).
    bootstrap_sha256: sha256(readFileSync('web/dist/cloud/bootstrap.sh')),
    tests: { ...tests, command: testsNote.slice(0, 300) }, audit: body.audit,
    commits: out('git', ['log', '-n', '300', '--format=%H%x09%s']).split('\n').filter(Boolean).map((line) => {
      const [sha, ...subject] = line.split('\t');
      return { sha, subject: subject.join('\t').slice(0, 500) };
    }),
    requests,
    sbom: body.sbom,
  };
  writeFileSync(EVIDENCE, JSON.stringify(evidence));
  await send(evidence);
  if (flag('--no-canary') || fast) return log('canary_skipped', { reason: fast ? '--fast' : '--no-canary' });
  if (!versionId) fail('canary needs the Worker version id, which wrangler did not print: run scripts/canary.mjs by hand');
  const minutes = args.includes('--canary-minutes') ? numberFlag('--canary-minutes', 15) : plan.postMinutes;
  let status = watch(plan, versionId, previous, { pin: false, minutes, ending: 'post-promote' });
  if (status === 3) status = watch(watchPlan('risky'), versionId, previous, { pin: false, minutes: watchPlan('risky').postMinutes, ending: 'post-promote-risky-rerun' });
  log('deploy_timings', { risk, total_s: Math.round((Date.now() - t0) / 1000), pre_stage_s: Math.round((stageEnd - t0) / 1000), tests_skipped: skip, stage: stage.results });
  if (status === 2) fail('canary breached the SLO and the Worker was rolled back; check the canary output for whether the incident request was filed');
  if (status !== 0) fail(`canary failed (exit ${status}): check production by hand`);
}

main().catch((error) => fail(String(error?.stack ?? error)));
