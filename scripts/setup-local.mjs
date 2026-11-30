#!/usr/bin/env node
// One-command local setup (RT-1541): a fresh clone runs on this machine with no cloud account and no private overlay.
//   1. .dev.vars  dev sign-in as owner@example.com (kept when the file already exists)
//   2. wrangler.jsonc rendered from the template (and the overlay, when this checkout has one)
//   3. local D1 migrations (the database lives in .wrangler/, nothing remote is touched)
//   4. sample organisation, project and request (scripts/sample-data.sql; skipped with --no-sample)
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEV_VARS = join(ROOT, '.dev.vars');
const DEV_EMAIL = 'owner@example.com';
const say = (event, fields = {}) => console.info(JSON.stringify({ event, ...fields }));

function run(label, command, args) {
  try {
    execFileSync(command, args, { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] });
  } catch (error) {
    console.error(JSON.stringify({ event: 'setup_local_failed', step: label, message: error instanceof Error ? error.message : String(error) }));
    process.exit(1);
  }
}

if (existsSync(DEV_VARS)) {
  say('dev_vars_kept', { file: '.dev.vars' });
} else {
  writeFileSync(DEV_VARS, [
    '# Local development only (git-ignored). Written by scripts/setup-local.mjs.',
    'ENVIRONMENT=dev',
    `DEV_USER_EMAIL=${DEV_EMAIL}`,
    `OWNER_EMAILS=${DEV_EMAIL}`,
    '',
  ].join('\n'));
  say('dev_vars_written', { file: '.dev.vars', user: DEV_EMAIL });
}

const wrangler = join(ROOT, 'node_modules', '.bin', 'wrangler');
if (!existsSync(wrangler)) {
  console.error(JSON.stringify({ event: 'setup_local_failed', step: 'dependencies', message: 'run pnpm install first' }));
  process.exit(1);
}
run('config', process.execPath, [join(ROOT, 'scripts', 'wrangler-config.mjs'), '--quiet']);
run('migrations', wrangler, ['d1', 'migrations', 'apply', 'rt-db', '--local']);
if (!process.argv.includes('--no-sample')) {
  run('sample data', wrangler, ['d1', 'execute', 'rt-db', '--local', '--file', join('scripts', 'sample-data.sql')]);
}
say('setup_local_done', { next: ['pnpm build:web', 'pnpm dev:local', 'open http://localhost:8787'], signed_in_as: DEV_EMAIL });
