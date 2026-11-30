#!/usr/bin/env node
// Weekly backup + restore drill (RT-1169, docs/RECOVERY.md "Weekly drill").
// For each target in scripts/backup-drill.targets.json (kind d1 here, mssql in backup-drill-mssql.mjs, pg in
// backup-drill-pg.mjs; pending ones are reported as skipped): back up, restore into a temporary database, compare
// table list, schema and row counts, measure RTO and RPO, delete the temporary database and dump files, and report.
// A failed drill exits 1 and, with --open-rt, opens an urgent request on the hub (RT_MCP_URL, RT_MCP_TOKEN, CF Access ids).
// Usage: node scripts/backup-drill.mjs [--target <name>] [--report <file.json>] [--open-rt] [--any-time]
// A D1 export blocks the live database while it runs, so the drill refuses (exit 2) outside the quiet hours (RT-1210).
// D1 needs CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID), the others the keys named in their adapters; never prints them.
// The hub cron backup_drill (src/services/backupDrillWeekly.ts) files the weekly run as an approved request.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drillMssql } from './backup-drill-mssql.mjs';
import { drillPg } from './backup-drill-pg.mjs';
import { VIRTUAL_SQL, dropArgs, exportPlan, rebuildArgs } from './search-index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

/**
 * A running D1 export blocks every other request to the database (Cloudflare D1 "Known limitations"): during the
 * drills of 2026-11-25 (20:24-20:45 GMT+7) the hub answered 500 "Currently processing a long-running export" (RT-1210).
 * The hub retries such statements for ~8-12 s, but the drill runs only in the quiet hours 02:00-05:00 GMT+7
 * (19:00-22:00 UTC) unless --any-time.
 */
export const QUIET_HOURS_UTC = [19, 22];

export function inQuietHours(date, [from, to] = QUIET_HOURS_UTC) {
  const hour = date.getUTCHours();
  return hour >= from && hour < to;
}

/** Row-count verdict: the restore is taken from an export made between the two live counts, so it must lie between them. */
export function countsMatch(before, after, restored) {
  const lo = Math.min(before, after);
  const hi = Math.max(before, after);
  return restored >= lo && restored <= hi;
}

/** Stable digest of the schema: sqlite_master rows sorted by name with whitespace collapsed. */
export function schemaDigest(rows) {
  const norm = rows
    .map((r) => `${r.type}:${r.name}:${String(r.sql ?? '').replace(/\s+/g, ' ').trim()}`)
    .sort()
    .join('\n');
  return createHash('sha256').update(norm).digest('hex');
}

/** Tables, in any order, from `SELECT name FROM sqlite_master` rows; internal tables are excluded. */
export function userTables(rows) {
  return rows
    .filter((r) => r.type === 'table' && !r.name.startsWith('sqlite_') && !r.name.startsWith('_cf_'))
    .map((r) => r.name)
    .sort();
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, cwd: root, timeout: 15 * 60 * 1000, ...opts });
  if (r.status !== 0) {
    const tail = `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').slice(-30).join('\n');
    r.tail = tail;
    const err = new Error(`${cmd} ${args.slice(0, 4).join(' ')} failed (exit ${r.status ?? r.signal}): ${tail.slice(-600)}`);
    err.full = tail; // full tail kept for the rate-limit check; reports only carry the short message
    throw err;
  }
  return r.stdout;
}

/** Seconds Cloudflare asks us to wait (API error 971, "Retry-After ... N second(s)" / retryAfterMs), or 0 when not rate limited. */
export function retryAfterSeconds(text) {
  if (!/code[": ]+971/.test(text)) return 0;
  const ms = /retryAfterMs"?:\s*(\d+)/.exec(text);
  if (ms) return Math.ceil(Number(ms[1]) / 1000);
  const sec = /wait (\d+) second/.exec(text);
  return sec ? Number(sec[1]) : 60;
}

let waited = 0; // seconds spent waiting for Cloudflare's rate limit, reported next to RTO

function wrangler(args) {
  for (let attempt = 0; ; attempt++) {
    try {
      return run('npx', ['--no-install', 'wrangler', ...args]);
    } catch (e) {
      const wait = retryAfterSeconds(String(e.full ?? e.message));
      if (!wait || attempt >= 4) throw e;
      console.error(`rate limited (971), waiting ${wait + 5} s before retrying ${args.slice(0, 2).join(' ')}`);
      waited += wait + 5;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, (wait + 5) * 1000);
    }
  }
}

function query(db, sql) {
  const out = wrangler(['d1', 'execute', db, '--remote', '--json', '--command', sql]);
  const parsed = JSON.parse(out.slice(out.indexOf('[')));
  return parsed[0].results;
}

function snapshot(db) {
  const master = query(db, "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL");
  const tables = userTables(master);
  const counts = {};
  // Few wrangler calls: each costs seconds, 118 tables one by one exceeded the drill's time budget. D1 allows only a few
  // UNION terms (SQLITE_ERROR "too many terms in compound SELECT"), so count with scalar subqueries, 40 per statement.
  for (let i = 0; i < tables.length; i += 40) {
    const batch = tables.slice(i, i + 40);
    const sql = `SELECT ${batch.map((t, j) => `(SELECT COUNT(*) FROM "${t.replace(/"/g, '""')}") AS c${j}`).join(', ')}`;
    const row = query(db, sql)[0];
    batch.forEach((t, j) => { counts[t] = Number(row[`c${j}`]); });
  }
  return { tables, counts, digest: schemaDigest(master.filter((r) => r.type !== 'table' || tables.includes(r.name))) };
}

export function compare(src0, src1, restored) {
  const problems = [];
  if (JSON.stringify(src0.tables) !== JSON.stringify(restored.tables)) problems.push('table list differs');
  if (src0.digest !== restored.digest && src1.digest !== restored.digest) problems.push('schema digest differs');
  for (const t of src0.tables) {
    if (!countsMatch(src0.counts[t], src1.counts[t] ?? src0.counts[t], restored.counts[t] ?? -1)) {
      problems.push(`rows of ${t}: restored ${restored.counts[t]} not in [${src0.counts[t]}, ${src1.counts[t]}]`);
    }
  }
  return problems;
}

/** Delete temporary databases a killed earlier run left behind (a hung or killed run cannot run its own cleanup). */
function sweepStale(database) {
  const out = wrangler(['d1', 'list', '--json']);
  for (const d of JSON.parse(out.slice(out.indexOf('['))).filter((x) => x.name.startsWith(`drill-${database}-`) && Date.now() - Date.parse(x.created_at) > 3 * 3600 * 1000)) {
    wrangler(['d1', 'delete', d.name, '--skip-confirmation']);
    console.error(`removed stale temporary database ${d.name}`);
  }
}

function drillD1(target) {
  const started = Date.now();
  const dir = mkdtempSync(join(tmpdir(), 'rt-drill-'));
  const tmpDb = `drill-${target.database}-${new Date().toISOString().slice(0, 10)}-${started % 100000}`;
  const report = { name: target.name, kind: 'd1', database: target.database, tmp_database: tmpDb, ok: false, problems: [] };
  let created = false;
  // RT-1688: D1 refuses to export a database that has a virtual table, so the request search index (derived data,
  // ADR 0174) is dropped before the snapshot and rebuilt right after the export; the hub searches on LIKE meanwhile.
  let dropped = false;
  const rebuildIndex = () => {
    if (!dropped) return;
    wrangler(rebuildArgs(target.database));
    dropped = false;
    report.search_index = 'dropped for the export and rebuilt';
  };
  try {
    try {
      sweepStale(target.database);
    } catch (e) {
      report.problems.push(`stale sweep failed: ${String(e.message).slice(0, 300)}`);
    }
    const plan = exportPlan(query(target.database, VIRTUAL_SQL).map((r) => r.name));
    if (plan.unknown.length) throw new Error(`virtual tables the drill cannot rebuild: ${plan.unknown.join(', ')} (D1 export does not support them)`);
    if (plan.drop) {
      dropped = true; // set first: a drop that errors half-way must still be rebuilt
      wrangler(dropArgs(target.database));
    }
    const src0 = snapshot(target.database);
    const tExport = Date.now();
    const raw = join(dir, 'export.sql');
    wrangler(['d1', 'export', target.database, '--remote', `--output=${raw}`]);
    report.export_seconds = (Date.now() - tExport) / 1000;
    rebuildIndex();
    report.backup_bytes = readFileSync(raw).length;
    const ordered = join(dir, 'ordered.sql');
    run('python3', ['-I', join(here, 'd1-dump-ordered.py'), raw, ordered]);
    created = true; // set first: a create that errors after making the database must still be cleaned
    wrangler(['d1', 'create', tmpDb]);
    const tImport = Date.now();
    wrangler(['d1', 'execute', tmpDb, '--remote', `--file=${ordered}`, '--yes']);
    report.import_seconds = (Date.now() - tImport) / 1000;
    const src1 = snapshot(target.database);
    const restored = snapshot(tmpDb);
    report.rto_seconds = Math.round((Date.now() - started) / 100) / 10;
    report.rate_limit_wait_seconds = waited;
    report.rto_seconds_net = Math.round((report.rto_seconds - waited) * 10) / 10;
    // Backup taken at export time; Time Travel (30 days, minute resolution) is the continuous layer in front of it.
    report.rpo_seconds_export = Math.round((Date.now() - tExport) / 1000);
    report.rpo_note = 'RPO of this export = age of the snapshot at verification; production RPO is the Time Travel bookmark (<= 60 s).';
    report.tables = restored.tables.length;
    report.rows = Object.values(restored.counts).reduce((a, b) => a + b, 0);
    report.problems.push(...compare(src0, src1, restored));
    report.ok = report.problems.length === 0;
  } catch (e) {
    report.problems.push(String(e.message ?? e));
  } finally {
    try {
      rebuildIndex();
    } catch (e) {
      report.ok = false;
      report.problems.push(`search index not rebuilt, run "node scripts/search-index.mjs rebuild --database ${target.database}": ${e.message}`);
      report.search_index = 'FAILED';
    }
    if (created) {
      try {
        wrangler(['d1', 'delete', tmpDb, '--skip-confirmation']);
        report.cleanup = 'temporary database deleted';
      } catch (e) {
        report.ok = false;
        report.problems.push(`cleanup failed, delete ${tmpDb} by hand: ${e.message}`);
        report.cleanup = 'FAILED';
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
  return report;
}

async function openRt(failed) {
  const { RT_MCP_URL, RT_MCP_TOKEN, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET } = process.env;
  if (!RT_MCP_URL || !RT_MCP_TOKEN) throw new Error('--open-rt needs RT_MCP_URL and RT_MCP_TOKEN');
  const lines = failed.map((f) => `- ${f.name}: ${f.problems.join('; ')}`).join('\n');
  const body = {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'create_request', arguments: {
      project_id: 'request-tracking', type: 'bug', severity: 'high', priority: 'urgent',
      title: `Diễn tập phục hồi hằng tuần thất bại (${failed.map((f) => f.name).join(', ')})`.slice(0, 150),
      description: `Lượt diễn tập khôi phục DB hằng tuần (scripts/backup-drill.mjs) thất bại:\n${lines}`,
      current_behavior: 'Bản sao lưu không khôi phục được hoặc số dòng/schema sau khôi phục không khớp.',
      expected_behavior: 'Khôi phục lên môi trường tạm khớp schema và số dòng, ghi RTO/RPO.',
      steps_to_reproduce: 'Chạy node scripts/backup-drill.mjs với CLOUDFLARE_API_TOKEN.',
      acceptance_criteria: 'Lượt diễn tập kế tiếp pass.', location: 'scripts/backup-drill.mjs', environment: 'Production',
      affected_scope: 'Khả năng phục hồi dữ liệu',
    } },
  };
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${RT_MCP_TOKEN}` };
  if (CF_ACCESS_CLIENT_ID) { headers['CF-Access-Client-Id'] = CF_ACCESS_CLIENT_ID; headers['CF-Access-Client-Secret'] = CF_ACCESS_CLIENT_SECRET ?? ''; }
  const res = await fetch(RT_MCP_URL, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`create_request HTTP ${res.status}`);
  const json = await res.json();
  if (json.error || json.result?.isError) throw new Error(`create_request refused: ${JSON.stringify(json.error ?? json.result).slice(0, 300)}`);
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const manifest = JSON.parse(readFileSync(join(here, 'backup-drill.targets.json'), 'utf8'));
  const only = opt('--target');
  const exportsD1 = manifest.targets.some((t) => t.kind === 'd1' && (!only || t.name === only));
  if (exportsD1 && !argv.includes('--any-time') && !inQuietHours(new Date())) {
    console.error('refused: a D1 export blocks every request to the live database while it runs; run between 02:00 and 05:00 GMT+7 (19:00-22:00 UTC), or pass --any-time when it cannot wait');
    process.exit(2);
  }
  const reports = [];
  for (const t of manifest.targets) {
    if (only && t.name !== only) continue;
    if (t.kind === 'd1') reports.push(drillD1(t));
    else if (t.kind === 'mssql') reports.push(await drillMssql(t));
    else if (t.kind === 'pg') reports.push(await drillPg(t));
    else reports.push({ name: t.name, kind: t.kind, ok: false, skipped: true, problems: [`not drilled: ${t.pending ?? 'no adapter'}`] });
  }
  const out = { at: new Date().toISOString(), reports };
  if (opt('--report')) writeFileSync(opt('--report'), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  const failed = reports.filter((r) => !r.ok && !r.skipped);
  if (!reports.some((r) => !r.skipped)) { console.error('no target was drilled (unknown --target or only pending targets)'); process.exit(1); }
  if (failed.length && argv.includes('--open-rt')) await openRt(failed);
  process.exit(failed.length ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
