#!/usr/bin/env node
// Starts the local stack for the Playwright journeys (RT-0318, M3): a fresh local D1 with every migration, the test
// accounts with live sessions, then `wrangler dev` serving the Worker and the built SPA (web/dist; run `pnpm build:web`
// first). Run by playwright.config.ts as its webServer.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACCOUNTS, PORT } from './accounts.mjs';

const STATE = 'e2e/.state';
const CONFIG = ['-c', 'e2e/wrangler.e2e.jsonc', '--persist-to', STATE];
const wrangler = (args) => execFileSync('npx', ['wrangler', ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;

rmSync(STATE, { recursive: true, force: true });
mkdirSync(STATE, { recursive: true });
wrangler(['d1', 'migrations', 'apply', 'rt-db-e2e', '--local', ...CONFIG]);

const at = '2026-11-01T00:00:00.000Z';
const seed = Object.values(ACCOUNTS).flatMap((a) => [
  `INSERT OR REPLACE INTO users (email, name, org, role, active, created_at) VALUES (${[a.email, a.name, a.org, a.role].map(quote).join(', ')}, 1, ${quote(at)});`,
  `INSERT INTO sessions (token_hash, email, kind, label, created_at, expires_at, last_seen_at) VALUES (${quote(sha256(a.token))}, ${quote(a.email)}, 'login', 'e2e', ${quote(at)}, '2099-01-01T00:00:00.000Z', ${quote(at)});`,
]);
const seedFile = join(STATE, 'seed.sql');
writeFileSync(seedFile, `${seed.join('\n')}\n`);
wrangler(['d1', 'execute', 'rt-db-e2e', '--local', ...CONFIG, '--file', seedFile]);

const dev = spawn('npx', ['wrangler', 'dev', ...CONFIG, '--port', String(PORT), '--ip', '127.0.0.1', '--show-interactive-dev-session=false'], { stdio: 'inherit' });
const stop = () => dev.kill('SIGTERM');
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
dev.on('exit', (code) => process.exit(code ?? 0));
