#!/usr/bin/env node
// The request search index (RT-1688, ADR 0174): requests_fts is an FTS5 virtual table that migration 0153 creates,
// fills and keeps in sync with triggers. It is derived data, so it can be dropped and rebuilt at any time; while it is
// gone the hub answers searches on its LIKE path (event request_search_fts_unavailable in the Worker log).
// Why this exists: `wrangler d1 export` refuses a database that has a virtual table (Cloudflare D1 import/export
// limits), so an export drops the index first and rebuilds it afterwards. scripts/backup-drill.mjs does both itself.
//   node scripts/search-index.mjs status  [--local] [--database rt-db]   # is the index there, how many rows
//   node scripts/search-index.mjs drop    [--local] [--database rt-db]   # before a manual `wrangler d1 export`
//   node scripts/search-index.mjs rebuild [--local] [--database rt-db]   # after the export, or after a restore
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SEARCH_INDEX = 'requests_fts';
/** Re-running the migration rebuilds the index: every statement in it is idempotent. */
export const REBUILD_FILE = 'migrations/0153_request_search_fts.sql';
export const DROP_SQL = [
  'DROP TRIGGER IF EXISTS requests_fts_ai', 'DROP TRIGGER IF EXISTS requests_fts_au', 'DROP TRIGGER IF EXISTS requests_fts_ad',
  `DROP TABLE IF EXISTS ${SEARCH_INDEX}`,
].join('; ');
export const VIRTUAL_SQL = "SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'";

/** What an export must do about the virtual tables it found: drop the search index, and refuse any it cannot rebuild. */
export function exportPlan(virtualNames) {
  const names = [...new Set(virtualNames)];
  return { drop: names.includes(SEARCH_INDEX), unknown: names.filter((n) => n !== SEARCH_INDEX) };
}

export const dropArgs = (database, where = '--remote') => ['d1', 'execute', database, where, '--yes', '--command', DROP_SQL];
export const rebuildArgs = (database, where = '--remote') => ['d1', 'execute', database, where, '--yes', `--file=${REBUILD_FILE}`];
export const statusArgs = (database, where = '--remote') => ['d1', 'execute', database, where, '--json', '--command', VIRTUAL_SQL];

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [action, ...rest] = process.argv.slice(2);
  const where = rest.includes('--local') ? '--local' : '--remote';
  const at = rest.indexOf('--database');
  const database = at >= 0 && rest[at + 1] ? rest[at + 1] : 'rt-db';
  const wrangler = (args) => {
    const res = spawnSync('pnpm', ['exec', 'wrangler', ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, cwd: fileURLToPath(new URL('..', import.meta.url)) });
    if (res.status !== 0) {
      console.error(`wrangler ${args.slice(0, 3).join(' ')} failed (exit ${res.status ?? res.signal}): ${`${res.stdout ?? ''}${res.stderr ?? ''}`.trim().slice(-600)}`);
      process.exit(1);
    }
    return String(res.stdout ?? '');
  };
  if (action === 'drop') {
    wrangler(dropArgs(database, where));
    console.info(JSON.stringify({ event: 'search_index_dropped', database, next: 'node scripts/search-index.mjs rebuild' }));
  } else if (action === 'rebuild') {
    wrangler(rebuildArgs(database, where));
    console.info(JSON.stringify({ event: 'search_index_rebuilt', database }));
  } else if (action === 'status') {
    const out = wrangler(statusArgs(database, where));
    const present = new RegExp(`"name":\\s*"${SEARCH_INDEX}"`).test(out);
    let rows = null;
    if (present) rows = Number(/"n":\s*(\d+)/.exec(wrangler(['d1', 'execute', database, where, '--json', '--command', `SELECT COUNT(*) AS n FROM ${SEARCH_INDEX}`]))?.[1] ?? NaN);
    console.info(JSON.stringify({ event: 'search_index_status', database, present, rows }));
    process.exit(present ? 0 : 1);
  } else {
    console.error('usage: node scripts/search-index.mjs <status|drop|rebuild> [--local] [--database rt-db]');
    process.exit(2);
  }
}
