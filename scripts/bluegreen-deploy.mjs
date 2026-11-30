#!/usr/bin/env node
// Blue-green deploy of a Fly app (RT-1360, ADR 0153, docs/deploy-bluegreen.md). Run from the app's own repo:
//   node <rt>/scripts/bluegreen-deploy.mjs preflight --config fly.toml
//   node <rt>/scripts/bluegreen-deploy.mjs check-migrations --dir migrations [--base origin/master] [--all]
//   node <rt>/scripts/bluegreen-deploy.mjs deploy --config fly.toml --app <fly-app> --project <rt-project-id>
//        --url https://<host>/<readiness path> [--probe-url <url>] [--settle 20] [--canary-minutes 15] [--no-canary]
//        [-- <extra fly deploy args, e.g. --local-only>]
// preflight: rules 1-2 of the standard (strategy bluegreen, no [mounts], a health check; warns on no readiness path or
//   kill_timeout). Reads the config through `fly config show --local`, so it needs a Fly token like any fly command.
// check-migrations: rule 3 (expand/contract) on the .sql files added since --base (every file with --all).
//   Exit 0 ok, 1 an unmarked contract change, 2 cannot check. "-- bluegreen-unsafe: <reason>" accepts a file.
// deploy: preflight, then fly deploy --strategy bluegreen while a 1-second probe of --probe-url (default --url) measures
//   downtime, then scripts/canary.mjs (health gate + automatic rollback to the previous release), then one bluegreen_done line.
//   Exit 0 done, 1 refused or fly deploy failed (bluegreen leaves the old machines serving), 2 the canary rolled back,
//   3 deployed and healthy but the probe saw downtime (the zero-downtime promise broke: find out why before the next deploy).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkMigrationSql, flyPreflight, summarizeProbe } from './bluegreenCore.mjs';
import { currentFlyVersion } from './canaryCore.mjs';

const argv = process.argv.slice(2);
const dash = argv.indexOf('--');
const args = dash === -1 ? argv : argv.slice(0, dash);
const extra = dash === -1 ? [] : argv.slice(dash + 1);
const command = args[0];
const opt = (name, fallback = '') => { const i = args.indexOf(`--${name}`); return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : fallback; };
const log = (event, fields = {}) => console.info(JSON.stringify({ event, ...fields }));
const die = (reason, code = 1) => { console.error(JSON.stringify({ event: 'bluegreen_error', reason })); process.exit(code); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PROBE_INTERVAL_MS = 1000;

function sh(cmd, cmdArgs) {
  const res = spawnSync(cmd, cmdArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.error) throw new Error(`${cmd} could not start: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} exited ${res.status}: ${(res.stderr ?? '').trim().slice(0, 300)}`);
  return res.stdout;
}

function number(name, fallback, min) {
  const value = Number(opt(name, String(fallback)));
  if (!Number.isFinite(value) || value < min) die(`--${name} must be a number >= ${min}`);
  return value;
}

function preflight(config) {
  if (!existsSync(config)) die(`${config} not found`);
  let parsed;
  try {
    parsed = JSON.parse(sh('fly', ['config', 'show', '--local', '--config', config]));
  } catch (error) {
    return die(`cannot read ${config} through fly config show --local (a Fly token is needed): ${error.message}`);
  }
  const result = flyPreflight(parsed);
  for (const warning of result.warnings) log('preflight_warning', { config, warning });
  log(result.ok ? 'preflight_ok' : 'preflight_refused', { config, app: parsed.app, checks: result.checks, problems: result.problems });
  return result;
}

function gitLines(gitArgs) {
  const res = spawnSync('git', gitArgs, { encoding: 'utf8' });
  if (res.status !== 0) die(`git ${gitArgs.join(' ')} failed: ${(res.stderr ?? '').trim().slice(0, 300)}`, 2);
  return res.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}

function checkMigrations() {
  const dir = opt('dir');
  if (!dir || !existsSync(dir)) die(`--dir ${dir || '(missing)'} is not a directory`, 2);
  const base = opt('base', 'origin/master');
  const files = args.includes('--all')
    ? readdirSync(dir).filter((f) => f.endsWith('.sql')).map((f) => join(dir, f))
    : [...gitLines(['diff', '--name-only', '--relative', '--diff-filter=A', base, '--', dir]), ...gitLines(['ls-files', '--others', '--exclude-standard', '--', dir])];
  let unsafe = 0;
  for (const file of [...new Set(files)].filter((f) => f.endsWith('.sql')).sort()) {
    const { violations, marker } = checkMigrationSql(readFileSync(file, 'utf8'));
    if (violations.length === 0) continue;
    if (marker) log('migration_marked', { file, violations, reason: marker });
    else { unsafe++; log('migration_unsafe', { file, violations, fix: 'split into expand now + contract in a later release, or add "-- bluegreen-unsafe: <reason>"' }); }
  }
  log('migrations_checked', { dir, base: args.includes('--all') ? 'all' : base, files: files.length, unsafe });
  process.exit(unsafe > 0 ? 1 : 0);
}

async function probeOnce(url) {
  const at = Date.now();
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000), headers: { 'cache-control': 'no-cache' } });
    await res.text();
    return { at, ok: res.status < 400, status: res.status };
  } catch (error) {
    return { at, ok: false, error: error instanceof Error ? error.name : 'Error' };
  }
}

/** Probes url every second until stopped; the samples feed summarizeProbe. */
function startProbe(url) {
  const samples = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const started = Date.now();
      samples.push(await probeOnce(url));
      await sleep(Math.max(0, PROBE_INTERVAL_MS - (Date.now() - started)));
    }
  })();
  return { samples, stop: async () => { running = false; await loop; } };
}

function flyDeploy(config, app) {
  const flyArgs = ['deploy', '--config', config, '--app', app, '--strategy', 'bluegreen', '--yes', ...extra];
  log('fly_deploy_started', { command: `fly ${flyArgs.join(' ')}` });
  return new Promise((resolve) => {
    const child = spawn('fly', flyArgs, { stdio: 'inherit' });
    child.on('error', (error) => { log('fly_deploy_error', { error: error.message }); resolve(1); });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

function releaseNumber(app) {
  try {
    return currentFlyVersion(JSON.parse(sh('fly', ['releases', '--app', app, '--json'])));
  } catch (error) {
    log('fly_releases_unreadable', { app, error: error.message });
    return null;
  }
}

function machineStates(app) {
  try {
    const states = {};
    for (const m of JSON.parse(sh('fly', ['machines', 'list', '--app', app, '--json']))) states[m.state] = (states[m.state] ?? 0) + 1;
    return states;
  } catch (error) {
    log('fly_machines_unreadable', { app, error: error.message });
    return null;
  }
}

async function deploy() {
  const config = opt('config', 'fly.toml');
  const app = opt('app');
  const project = opt('project');
  const url = opt('url');
  const probeUrl = opt('probe-url', url);
  if (!app) die('--app is required');
  if (!project) die('--project (the Request Tracking project id, for the canary incident) is required');
  if (!/^https:\/\//.test(url) || !/^https:\/\//.test(probeUrl)) die('--url and --probe-url must be https URLs');
  const settleMs = number('settle', 20, 0) * 1000;
  const canaryMinutes = number('canary-minutes', 15, 0.01);
  const pre = preflight(config);
  if (!pre.ok) die(`preflight refused ${config}: ${pre.problems.join('; ')}`);
  const from = releaseNumber(app);
  const probe = startProbe(probeUrl);
  const deployExit = await flyDeploy(config, app);
  await sleep(settleMs);
  await probe.stop();
  const downtime = summarizeProbe(probe.samples, PROBE_INTERVAL_MS);
  const evidence = { app, project, config, from_release: from, to_release: releaseNumber(app), probe_url: probeUrl, downtime, machines: machineStates(app) };
  if (deployExit !== 0) {
    log('bluegreen_done', { ...evidence, outcome: 'deploy_failed', fly_exit: deployExit });
    return die(`fly deploy exited ${deployExit}; with bluegreen the old machines keep serving (check \`fly status --app ${app}\`)`);
  }
  let canary = 'skipped';
  if (!args.includes('--no-canary')) {
    const script = fileURLToPath(new URL('./canary.mjs', import.meta.url));
    const res = spawnSync('node', [script, '--target', 'fly', '--app', app, '--project', project, '--url', url, '--minutes', String(canaryMinutes),
      ...(evidence.to_release ? ['--version', String(evidence.to_release)] : [])], { stdio: 'inherit' });
    canary = res.status === 0 ? 'healthy' : res.status === 2 ? 'rolled_back' : `error exit ${res.status}`;
  }
  const outcome = canary === 'rolled_back' ? 'rolled_back' : canary.startsWith('error') ? 'canary_error' : downtime.failed > 0 ? 'downtime' : 'ok';
  log('bluegreen_done', { ...evidence, canary, outcome });
  process.exit({ ok: 0, downtime: 3, rolled_back: 2 }[outcome] ?? 1);
}

if (command === 'preflight') process.exit(preflight(opt('config', 'fly.toml')).ok ? 0 : 1);
else if (command === 'check-migrations') checkMigrations();
else if (command === 'deploy') deploy().catch((error) => die(String(error?.stack ?? error)));
else die('usage: bluegreen-deploy.mjs preflight | check-migrations | deploy (see the header of this file)');
