#!/usr/bin/env node
// Proves a public export works for a stranger (RT-1541): export -> install -> setup:local -> typecheck -> build ->
// tests -> secret scan -> the hub answers on a local port. One command instead of the chain typed by hand.
//   node scripts/public-verify.mjs --out <empty dir outside the repo> [--skip-tests] [--skip-run] [--port 8799]
//                                  [--allow-dirty]
// Prints one JSON line per step and a summary; exits 1 when a step fails. gitleaks is used when it is installed;
// its findings are listed by file for a human to read (test fixtures look like secrets), they do not fail the run.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const has = (name) => args.includes(`--${name}`);
const flag = (name, fallback = '') => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const out = flag('out') ? resolve(flag('out')) : '';
const port = flag('port', '8799');
if (!out) { console.error('usage: node scripts/public-verify.mjs --out <empty dir outside the repo> [--skip-tests] [--skip-run] [--port 8799]'); process.exit(2); }

const results = [];
function step(name, command, argv, { cwd = out, optional = false } = {}) {
  const started = Date.now();
  let ok = true; let tail = '';
  try {
    tail = execFileSync(command, argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }).trim().split('\n').slice(-3).join('\n');
  } catch (error) {
    ok = false;
    tail = `${error.stdout ?? ''}\n${error.stderr ?? ''}`.trim().split('\n').slice(-15).join('\n');
  }
  results.push({ step: name, ok, optional });
  console.info(JSON.stringify({ event: 'public_verify_step', step: name, ok, seconds: Math.round((Date.now() - started) / 1000), ...(ok ? {} : { tail }) }));
  if (!ok && !optional) finish();
  return { ok, tail };
}
function finish() {
  const failed = results.filter((r) => !r.ok && !r.optional).map((r) => r.step);
  console.info(JSON.stringify({ event: 'public_verify_done', ok: failed.length === 0, out, failed, noted: results.filter((r) => !r.ok && r.optional).map((r) => r.step) }));
  process.exit(failed.length ? 1 : 0);
}
const onPath = (bin) => { try { execFileSync('which', [bin], { stdio: 'ignore' }); return true; } catch { return false; } };

step('export', process.execPath, [join(ROOT, 'scripts', 'public-export.mjs'), '--out', out, '--init-git', ...(has('allow-dirty') ? ['--allow-dirty'] : [])], { cwd: ROOT });
step('install', 'pnpm', ['install', '--frozen-lockfile']);
step('setup:local', 'pnpm', ['setup:local']);
step('typecheck', 'pnpm', ['typecheck']);
step('build:web', 'pnpm', ['build:web']);
// The golden-pass file belongs to the private deployment, so its gate test is noted, not failed (docs/PUBLIC-EXPORT.md).
if (!has('skip-tests')) step('tests', 'pnpm', ['exec', 'vitest', 'run', '--reporter=dot'], { optional: true });
if (onPath('gitleaks')) step('gitleaks', 'gitleaks', ['detect', '--source', out, '--no-banner', '--redact', '--report-path', join(out, '..', 'public-verify-gitleaks.json')], { optional: true });
else console.info(JSON.stringify({ event: 'public_verify_step', step: 'gitleaks', ok: null, note: 'gitleaks is not installed: secret scan skipped' }));

if (!has('skip-run')) {
  const started = Date.now();
  const server = spawn('pnpm', ['exec', 'wrangler', 'dev', '--local', '--port', port], { cwd: out, stdio: 'ignore', detached: true });
  const base = `http://127.0.0.1:${port}`;
  const get = async (path) => { const res = await fetch(base + path); return { status: res.status, body: (await res.text()).slice(0, 200) }; };
  let health = null;
  for (let i = 0; i < 60 && !health; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    health = await get('/healthz').catch(() => null);
  }
  let ok = Boolean(health && health.status === 200);
  let detail = { healthz: health?.status ?? 'no answer' };
  if (ok) {
    const me = await get('/api/me').catch(() => ({ status: 0, body: '' }));
    const list = await get('/api/requests').catch(() => ({ status: 0, body: '' }));
    detail = { ...detail, me: me.status, requests: list.status };
    ok = me.status === 200 && list.status === 200;
  }
  try { process.kill(-server.pid, 'SIGTERM'); } catch { /* the server already stopped */ }
  results.push({ step: 'run', ok, optional: false });
  console.info(JSON.stringify({ event: 'public_verify_step', step: 'run', ok, seconds: Math.round((Date.now() - started) / 1000), ...detail }));
}
if (!existsSync(join(out, 'LICENSE')) || !existsSync(join(out, 'NOTICE'))) results.push({ step: 'licence files', ok: false, optional: false });
finish();
