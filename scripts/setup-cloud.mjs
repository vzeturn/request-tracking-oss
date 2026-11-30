#!/usr/bin/env node
// One-command first deploy of your own copy (RT-1541): on a Cloudflare account that has nothing of this project yet it
// creates the D1 database, the R2 bucket and the queue, writes the private overlay, applies the migrations, deploys
// the Worker and prints a one-time sign-in link for the owner. Run `wrangler login` first (or set
// CLOUDFLARE_API_TOKEN); with several accounts pass --account or set CLOUDFLARE_ACCOUNT_ID.
//   pnpm setup:cloud --owner you@example.com [--account <id>] [--url https://hub.example.com]
//                    [--worker request-tracking] [--db rt-db] [--bucket rt-attachments] [--queue rt-events]
//                    [--org demo] [--no-sample]
// Run again after a failure: what exists is reused, an existing overlay is kept as it is. Nothing here is for the
// real hub of an existing deployment; that one ships through `pnpm run deploy`.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonc } from './wranglerConfigCore.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SECRETS = join(ROOT, 'deploy', 'secrets');
const OVERLAY = join(SECRETS, 'wrangler.overlay.jsonc');
const KEYS = join(SECRETS, 'setup-cloud.env');
const PENDING_URL = 'https://pending.invalid';
const args = process.argv.slice(2);
const flag = (name, fallback = '') => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const say = (event, fields = {}) => console.info(JSON.stringify({ event, ...fields }));
const fail = (step, message) => { console.error(JSON.stringify({ event: 'setup_cloud_failed', step, message })); process.exit(1); };

const names = { worker: flag('worker', 'request-tracking'), db: flag('db', 'rt-db'), bucket: flag('bucket', 'rt-attachments'), queue: flag('queue', 'rt-events') };
const owner = flag('owner').toLowerCase();
const org = flag('org', 'demo');
const account = flag('account', process.env.CLOUDFLARE_ACCOUNT_ID ?? '');
const givenUrl = flag('url').replace(/\/+$/, '');
if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(owner)) fail('arguments', '--owner <e-mail> is required: the first owner of this hub');
if (givenUrl && !/^https:\/\/[^/]+$/.test(givenUrl)) fail('arguments', '--url must be an https origin, e.g. https://hub.example.com');
for (const [key, value] of Object.entries({ ...names, org })) if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(value)) fail('arguments', `--${key} must be lower-case letters, digits and dashes`);

const env = { ...process.env, ...(account ? { CLOUDFLARE_ACCOUNT_ID: account } : {}) };
const wranglerBin = join(ROOT, 'node_modules', '.bin', 'wrangler');
if (!existsSync(wranglerBin)) fail('dependencies', 'run pnpm install first');
/** Runs a command and returns { ok, out }; wrangler writes its errors to either stream. */
function exec(command, argv, input) {
  try {
    return { ok: true, out: execFileSync(command, argv, { cwd: ROOT, env, encoding: 'utf8', input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }) };
  } catch (error) {
    return { ok: false, out: `${error.stdout ?? ''}\n${error.stderr ?? ''}\n${error.message ?? ''}` };
  }
}
const wrangler = (...argv) => exec(wranglerBin, argv);
const must = (step, result) => { if (!result.ok) fail(step, result.out.trim().split('\n').filter(Boolean).slice(-12).join('\n')); return result.out; };
const exists = (result) => /already exists|already taken|10004|11009/i.test(result.out);
const render = () => must('config', exec(process.execPath, [join(ROOT, 'scripts', 'wrangler-config.mjs'), '--quiet']));
const sqlNow = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

function databaseId() {
  const created = wrangler('d1', 'create', names.db);
  const id = created.out.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)?.[0];
  if (created.ok && id) return id;
  if (!exists(created)) must('d1 create', created);
  const list = JSON.parse(must('d1 list', wrangler('d1', 'list', '--json')));
  const found = list.find((d) => d.name === names.db);
  if (!found) fail('d1 list', `database ${names.db} was not created and is not listed`);
  return found.uuid;
}

function writeOverlay(url) {
  mkdirSync(SECRETS, { recursive: true });
  const overlay = {
    name: names.worker,
    ...(account ? { account_id: account } : {}),
    d1_databases: [{ binding: 'DB', database_name: names.db, database_id: databaseId(), migrations_dir: 'migrations' }],
    r2_buckets: [{ binding: 'FILES', bucket_name: names.bucket }],
    queues: {
      producers: [{ binding: 'EVENTS', queue: names.queue }],
      consumers: [{ queue: names.queue, max_batch_size: 10, max_batch_timeout: 1, max_retries: 3, retry_delay: 10 }],
    },
    vars: { PUBLIC_URL: url, BILLED_ORG: org, OWNER_EMAILS: owner, ...(account ? { CF_ACCOUNT_ID: account } : {}) },
  };
  writeFileSync(OVERLAY, `// This deployment's private values (git-ignored). Written by scripts/setup-cloud.mjs; docs/DEPLOY-CONFIG.md.\n${JSON.stringify(overlay, null, 2)}\n`);
  say('overlay_written', { file: 'deploy/secrets/wrangler.overlay.jsonc' });
}

function deploy() {
  must('build', exec('pnpm', ['build:web']));
  const out = must('deploy', wrangler('deploy'));
  return out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/)?.[0] ?? '';
}

if (existsSync(OVERLAY)) {
  say('overlay_kept', { file: 'deploy/secrets/wrangler.overlay.jsonc' });
} else {
  writeOverlay(givenUrl || PENDING_URL);
}
for (const [step, result] of [['r2 bucket', wrangler('r2', 'bucket', 'create', names.bucket)], ['queue', wrangler('queues', 'create', names.queue)]]) {
  if (!result.ok && !exists(result)) must(step, result);
  say('resource_ready', { resource: step });
}
render();
must('migrations', wrangler('d1', 'migrations', 'apply', names.db, '--remote'));
say('migrations_applied', { database: names.db });

let url = deploy();
const overlayText = readFileSync(OVERLAY, 'utf8');
if (parseJsonc(overlayText).vars?.PUBLIC_URL === PENDING_URL) {
  if (!url) fail('deploy', 'the deploy printed no workers.dev address; run again with --url https://<your-hub-host>');
  writeFileSync(OVERLAY, overlayText.replace(PENDING_URL, url));
  render();
  deploy(); // again, so the hub and the files it serves know their own address
} else {
  url = String(parseJsonc(overlayText).vars?.PUBLIC_URL ?? url);
}
say('deployed', { url });

if (!existsSync(KEYS)) {
  const token = randomBytes(32).toString('hex');
  must('secret', exec(wranglerBin, ['secret', 'put', 'RT_MCP_TOKEN'], token));
  writeFileSync(KEYS, `# Written by scripts/setup-cloud.mjs: the bearer of the MCP door (${url}/mcp).\nRT_MCP_TOKEN=${token}\n`);
  chmodSync(KEYS, 0o600);
  say('mcp_token_set', { file: 'deploy/secrets/setup-cloud.env' });
}

// The first owner and a one-time device link (ADR 0003): owner and org passed the patterns above, the rest is hex.
const code = randomBytes(32).toString('hex');
const hash = createHash('sha256').update(code).digest('hex');
const statements = [
  `INSERT OR IGNORE INTO users (email, name, org, role, active, created_at) VALUES ('${owner}', 'Owner', 'sr', 'owner', 1, ${sqlNow})`,
  `INSERT INTO device_links (code_hash, email, label, created_at, expires_at) VALUES ('${hash}', '${owner}', 'First device', ${sqlNow}, strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day'))`,
];
must('owner', wrangler('d1', 'execute', names.db, '--remote', '--yes', '--command', statements.join('; ')));
if (!args.includes('--no-sample')) must('sample data', wrangler('d1', 'execute', names.db, '--remote', '--yes', '--file', join('scripts', 'sample-data.sql')));
say('setup_cloud_done', { url, sign_in_once: `${url}/device/${code}`, valid: '24 hours', next: 'docs/DEPLOY-CONFIG.md: your own domain, Cloudflare Access sign-in, e-mail, Discord' });
