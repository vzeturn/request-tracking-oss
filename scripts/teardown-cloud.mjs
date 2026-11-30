#!/usr/bin/env node
// Removes what `pnpm setup:cloud` created for a TEST copy: the Worker, its queue, its D1 database and its R2 bucket.
// Every name is a parameter and none has a default, so nothing is removed by accident:
//   node scripts/teardown-cloud.mjs --worker <name> --db <name> --bucket <name> --queue <name> --confirm <worker name>
//                                   [--account <id>]
// Refuses the Worker named in this checkout's own overlay (the real hub). The D1 database and its data are gone for
// good; an R2 bucket must be empty. Order matters: the queue cannot go while a Worker still binds it.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonc } from './wranglerConfigCore.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : ''; };
const say = (event, fields = {}) => console.info(JSON.stringify({ event, ...fields }));
const fail = (step, message) => { console.error(JSON.stringify({ event: 'teardown_cloud_failed', step, message })); process.exit(1); };

const names = { worker: flag('worker'), db: flag('db'), bucket: flag('bucket'), queue: flag('queue') };
for (const [key, value] of Object.entries(names)) if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(value)) fail('arguments', `--${key} <name> is required`);
if (flag('confirm') !== names.worker) fail('arguments', '--confirm must repeat the Worker name');
const overlayFile = process.env.RT_WRANGLER_OVERLAY_FILE || join(ROOT, 'deploy', 'secrets', 'wrangler.overlay.jsonc');
const own = existsSync(overlayFile) ? parseJsonc(readFileSync(overlayFile, 'utf8')) : {};
const ownNames = [own.name, ...(own.d1_databases ?? []).map((d) => d.database_name), ...(own.r2_buckets ?? []).map((b) => b.bucket_name), ...(own.queues?.producers ?? []).map((q) => q.queue)];
const clash = Object.values(names).find((n) => ownNames.includes(n));
if (clash) fail('arguments', `${clash} belongs to this checkout's own deployment; this script only removes test copies`);

const account = flag('account') || process.env.CLOUDFLARE_ACCOUNT_ID || '';
const env = { ...process.env, CI: '1', ...(account ? { CLOUDFLARE_ACCOUNT_ID: account } : {}) };
const wranglerBin = join(ROOT, 'node_modules', '.bin', 'wrangler');
function wrangler(...argv) {
  try {
    return { ok: true, out: execFileSync(wranglerBin, argv, { cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (error) {
    return { ok: false, out: `${error.stdout ?? ''}\n${error.stderr ?? ''}` };
  }
}
const gone = (result) => /not found|does not exist|10007|10006|11000|7404|Couldn't find/i.test(result.out);

const steps = [
  ['worker', () => wrangler('delete', '--name', names.worker, '--force')],
  ['queue consumer', () => wrangler('queues', 'consumer', 'remove', names.queue, names.worker)],
  ['queue', () => wrangler('queues', 'delete', names.queue)],
  ['d1', () => wrangler('d1', 'delete', names.db, '--skip-confirmation')],
  ['r2 bucket', () => wrangler('r2', 'bucket', 'delete', names.bucket)],
];
let failed = 0;
for (const [step, run] of steps) {
  const result = run();
  const absent = !result.ok && gone(result);
  if (result.ok || absent || step === 'queue consumer') { say('removed', { step, was_absent: absent || !result.ok }); continue; }
  failed += 1;
  console.error(JSON.stringify({ event: 'teardown_step_failed', step, message: result.out.trim().split('\n').filter(Boolean).slice(-4).join('\n') }));
}
if (failed) fail('teardown', `${failed} step(s) failed; fix and run again (finished steps are skipped as absent)`);
say('teardown_cloud_done', names);
