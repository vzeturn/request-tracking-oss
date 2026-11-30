#!/usr/bin/env node
// Post-release canary with automatic rollback (RT-1175, ADR 0142). Run right after a production deploy:
//   node scripts/canary.mjs --target worker --url https://<hub host>/healthz --version <new version id> [--previous <id>]
//   node scripts/canary.mjs --target fly --app <fly-app> --project <rt-project-id> --url https://<app>.fly.dev/<health path> [--version <release number>]
// --pin (worker only, RT-1360 gradual stage): every probe carries Cloudflare-Workers-Version-Overrides so it reaches --version
// even while that version takes only a slice of the traffic; --worker names the script (default request-tracking).
// For --minutes (default 15) it GETs the url every --interval seconds (default 30). A breach of the SLO (see canaryCore.mjs) rolls back
// to the previous release (wrangler rollback / fly deploy --image) and files one incident request on the hub. Exit 0 healthy,
// 2 rolled back (the deploy is bad), 1 error. --dry-run decides but runs no rollback command. RT_INGEST_TOKEN files the incident.
import { spawnSync } from 'node:child_process';
import { versionOverride } from './bluegreenCore.mjs';
import { currentFlyVersion, DEFAULT_SLO, pickFlyPrevious, pickWorkerPrevious, runCanary } from './canaryCore.mjs';
import { hubUrl } from './hubUrl.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback = '') => { const i = args.indexOf(`--${name}`); return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : fallback; };
const dryRun = args.includes('--dry-run');
const target = opt('target');
const url = opt('url');
const app = opt('app');
const project = opt('project', target === 'fly' ? '' : 'request-tracking');
const pin = args.includes('--pin');
const worker = opt('worker', 'request-tracking');
const log = (event, fields = {}) => console.info(JSON.stringify({ event, ...fields }));
const die = (message) => { console.error(JSON.stringify({ event: 'canary_error', reason: message })); process.exit(1); };

function sh(cmd, cmdArgs) {
  const res = spawnSync(cmd, cmdArgs, { encoding: 'utf8', input: 'y\n', maxBuffer: 64 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} exited ${res.status}: ${(res.stderr ?? '').slice(0, 300)}`);
  return res.stdout;
}

async function probeOnce() {
  const started = Date.now();
  try {
    const headers = pin ? { 'cloudflare-workers-version-overrides': versionOverride(worker, opt('version')) } : {};
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers });
    return { ok: res.status >= 200 && res.status < 300, ms: Date.now() - started, status: res.status };
  } catch (error) {
    return { ok: false, ms: Date.now() - started, error: error instanceof Error ? error.name : 'Error' };
  }
}

/** Resolves what to roll back to and how, before the watch starts, so a breach acts at once. */
function plan() {
  if (target === 'worker') {
    const version = opt('version');
    if (!version) die('--version (the new Worker version id) is required for --target worker');
    let previous = opt('previous');
    if (!previous) previous = pickWorkerPrevious(JSON.parse(sh('pnpm', ['exec', 'wrangler', 'deployments', 'list', '--json'])), version);
    if (!previous) die('no earlier Worker version found to roll back to');
    return { from: version, to: previous, run: (why) => sh('pnpm', ['exec', 'wrangler', 'rollback', previous, '--message', `canary rollback: ${why}`.slice(0, 100)]) };
  }
  if (target === 'fly') {
    if (!app) die('--app is required for --target fly');
    const releases = JSON.parse(sh('fly', ['releases', '--app', app, '--json']));
    const current = Number(opt('version')) || currentFlyVersion(releases);
    const previous = pickFlyPrevious(releases, current);
    if (!previous) die(`no earlier complete Fly release of ${app} to roll back to`);
    return { from: `v${current}`, to: `v${previous.version}`, run: () => sh('fly', ['deploy', '--app', app, '--image', previous.image, '--remote-only', '--depot=false']) };
  }
  return die('--target must be worker or fly');
}

async function reportToHub(p, event) {
  if (dryRun) { log('canary_report_skipped', { reason: 'dry run', would_report: event }); return; }
  const token = process.env.RT_INGEST_TOKEN?.trim();
  if (!token) throw new Error('RT_INGEST_TOKEN not set: no incident request was filed');
  // The hub: env RT_URL, else PUBLIC_URL of this checkout's rendered wrangler.jsonc (RT-1541); neither throws.
  const res = await fetch(`${hubUrl()}/api/ingest/canary-rollback`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ project_id: project, target, app, url, from: p.from, to: p.to, ...event }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`hub ingest HTTP ${res.status}: ${text.slice(0, 300)}`);
  log('canary_incident_filed', JSON.parse(text));
}

function number(name, fallback, min) {
  const value = Number(opt(name, String(fallback)));
  if (!Number.isFinite(value) || value < min) die(`--${name} must be a number >= ${min}`);
  return value;
}

async function main() {
  if (!/^https:\/\//.test(url)) die('--url must be an https URL');
  if (!project) die('--project (the Request Tracking project id of the Fly app) is required for --target fly');
  if (pin && (target !== 'worker' || !opt('version'))) die('--pin needs --target worker and --version');
  const p = plan();
  log('canary_started', { target, app, from: p.from, to: p.to, minutes: number('minutes', 15, 0.01), pinned: pin, dry_run: dryRun });
  const result = await runCanary({
    probe: probeOnce, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: Date.now,
    minutes: number('minutes', 15, 0.01), intervalSeconds: number('interval', 30, 1), slo: DEFAULT_SLO,
    earlyStopSamples: opt('early-stop') ? number('early-stop', 20, 1) : null,
    rollback: async (reasons) => {
      log('canary_breach', { reasons });
      if (dryRun) return `${p.to} (dry run, not executed)`;
      p.run(reasons[0] ?? 'SLO breach');
      return p.to;
    },
    report: (event) => reportToHub(p, event),
  });
  log('canary_done', result);
  // RT-1530: exit 3 = healthy but --early-stop never reached its sample count; the caller runs the risky window.
  if (result.outcome !== 'healthy') process.exit(2);
  process.exit(opt('early-stop') && !result.earlyStopped ? 3 : 0);
}

main().catch((error) => die(String(error?.message ?? error)));
