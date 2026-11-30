// Postgres adapter of the weekly restore drill (RT-1169, docs/RECOVERY.md "Weekly drill").
// One throwaway container on the scratch Docker host (Fly app rt-docker-host in the hub's Fly org, BACKUP_SCRATCH_HOST) does the
// whole drill: snapshot the source (exact row count per table + schema shape), pg_dump -Fc (a fresh full backup),
// start a private Postgres of the source's major version inside the container (unix socket only, nothing listens on
// TCP), recreate the roles (no passwords), pg_restore with owners and grants, snapshot the source again and the restored
// copy, print the three snapshots. The container is removed afterwards (--rm, then docker rm -f), so the data never
// leaves Fly and nothing is kept. Here we compare, measure RTO/RPO and report.
// Source: a read-only connection string (role rt_drill_ro, BYPASSRLS, default_transaction_read_only) in the env var named
// by the target's url_env; it is passed to docker by name (-e VAR), never on a command line, and redacted from errors.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { compareSnapshots } from './backup-drill-compare.mjs';

const PREFIX = 'rt-drill-pg-';
const STALE_MS = 3 * 3600 * 1000;
const DRILL_TIMEOUT_MS = 45 * 60 * 1000;

/** Restore into the source's own major version: a newer server would not prove the backup restores where it runs. */
export function pgImage(serverVersionNum) {
  const major = Math.floor(Number(serverVersionNum) / 10000);
  if (!Number.isInteger(major) || major < 13) throw new Error('unsupported server_version_num ' + serverVersionNum);
  return 'postgres:' + major;
}

/**
 * Production rows may only be restored on the remote scratch host (inside Fly, where the .internal hosts resolve), never
 * on a local daemon such as a laptop's Docker.
 */
export function assertScratchDocker(dockerHost) {
  if (!dockerHost) throw new Error('DOCKER_HOST is not set: open the scratch host tunnel first (docs/DOCKER_HOST.md)');
  if (!/^tcp:\/\//.test(dockerHost)) throw new Error('refused: DOCKER_HOST ' + dockerHost + ' is a local daemon, not the scratch host (rt-docker-host)');
}

/**
 * pg_dump writes expressions as Postgres deparses them, and the restored server parses and deparses them again:
 * `col IN ('a','b')` on a varchar column is stored as `ANY ((ARRAY['a'::character varying])::text[])` on the source and
 * comes back as `ANY (ARRAY[('a'::character varying)::text])`. Same meaning, other text. Drop the text casts and the
 * parentheses and whitespace before comparing, so only real differences count.
 */
export function normalizeShape(line) {
  return String(line).replace(/::(?:character varying|text\[\]|text\b|bpchar\b|varchar\b)/g, '').replace(/[()\s]/g, '');
}

/** Lines "kind|key|value...": T = exact row count of a table, every other kind is schema shape. Other lines are noise. */
export function parsePgSnapshot(text) {
  const tables = {};
  const shape = [];
  for (const line of String(text).split('\n').map((l) => l.trim())) {
    const m = /^([A-Z])\|([^|]+)\|(.*)$/.exec(line);
    if (!m) continue;
    if (m[1] === 'T') tables[m[2]] = Number(m[3]);
    else shape.push(normalizeShape(line));
  }
  shape.sort();
  return { tables, shape, digest: createHash('sha256').update(shape.join('\n')).digest('hex'), objects: shape.length };
}

/** Shape lines only one side has ("-" source only, "+" restored only), for a report that says what differs. */
export function shapeDiff(source, restored, max = 12) {
  const a = new Set(source.shape);
  const b = new Set(restored.shape);
  return [...source.shape.filter((l) => !b.has(l)).map((l) => '-' + l), ...restored.shape.filter((l) => !a.has(l)).map((l) => '+' + l)]
    .slice(0, max)
    .map((l) => l.slice(0, 240));
}

/** Splits the drill container's stdout at its @@ markers. */
export function splitDrillOutput(out) {
  const sections = { before: [], after: [], restored: [] };
  const marks = {};
  const restoreErrors = [];
  let bytes = null;
  let done = false;
  let cur = null;
  for (const line of String(out).split('\n')) {
    const mark = /^@@MARK (\w+) ([\d.]+)$/.exec(line);
    if (mark) { marks[mark[1]] = Number(mark[2]); continue; }
    const size = /^@@BYTES (\d+)$/.exec(line);
    if (size) { bytes = Number(size[1]); continue; }
    if (line === '@@BEFORE') cur = 'before';
    else if (line === '@@AFTER') cur = 'after';
    else if (line === '@@RESTORED') cur = 'restored';
    else if (line === '@@RESTORE_ERRORS') cur = 'errors';
    else if (line === '@@END_ERRORS') cur = null;
    else if (line === '@@DONE') { done = true; cur = null; }
    else if (cur === 'errors') { if (line.trim()) restoreErrors.push(line.trim()); }
    else if (cur) sections[cur].push(line);
  }
  return { before: sections.before.join('\n'), after: sections.after.join('\n'), restored: sections.restored.join('\n'), marks, bytes, restoreErrors, done };
}

/** Removes any connection string and the password itself from text that may reach a report or a log. */
export function redact(text, url) {
  let out = String(text ?? '').replace(/postgres(?:ql)?:\/\/\S+/g, '<url>');
  const pw = /^\w+:\/\/[^:@/]*:([^@]+)@/.exec(String(url ?? ''))?.[1];
  if (pw && pw.length >= 4) out = out.split(pw).join('***');
  return out;
}

/** Host and database of a connection string, for the report (no user, no password). */
export function describeUrl(url) {
  const m = /^\w+:\/\/[^@]*@([^:/?]+)(?::\d+)?\/([^?]*)/.exec(String(url ?? ''));
  return m ? { host: m[1], database: decodeURIComponent(m[2]) } : { host: '?', database: '?' };
}

/** Our own drill containers (name prefix) a killed earlier run left behind for more than three hours. */
export function staleDrillContainers(rows, now = Date.now()) {
  return rows
    .filter((r) => String(r.Names).startsWith(PREFIX))
    .filter((r) => {
      const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d)/.exec(String(r.CreatedAt));
      return m && now - Date.parse(m[1] + 'T' + m[2] + m[3] + ':' + m[4]) > STALE_MS;
    })
    .map((r) => r.Names);
}

// Schema shape + exact counts, one line per object, comparable across the source and the restored copy. Owners and
// grants are not compared (roles exist on both sides, but a role's OIDs and memberships are cluster details).
const NS = "n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp)'";
const NOT_EXT = (cls, oid) => "NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='" + cls + "'::regclass AND d.objid=" + oid + " AND d.deptype='e')";
const ONE = (expr) => "regexp_replace(" + expr + ", '\\s+', ' ', 'g')";
export const SNAPSHOT_SQL = [
  "SET statement_timeout = '20min';",
  "SELECT 'T', format('%I.%I', n.nspname, c.relname), (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND " + NS + " AND " + NOT_EXT('pg_class', 'c.oid') + ";",
  "SELECT 'N', nspname, '' FROM pg_namespace n WHERE " + NS + ";",
  "SELECT 'E', extname, extversion FROM pg_extension;",
  "SELECT 'C', format('%I.%I.%I', n.nspname, c.relname, a.attname), format_type(a.atttypid, a.atttypmod), a.attnotnull, " + ONE("coalesce(pg_get_expr(ad.adbin, ad.adrelid), '')") + " FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef ad ON ad.adrelid=a.attrelid AND ad.adnum=a.attnum WHERE a.attnum>0 AND NOT a.attisdropped AND c.relkind IN ('r','p','v','m','f') AND " + NS + " AND " + NOT_EXT('pg_class', 'c.oid') + ";",
  "SELECT 'K', format('%I.%I.%I', n.nspname, c.relname, k.conname), " + ONE('pg_get_constraintdef(k.oid)') + " FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE " + NS + ";",
  "SELECT 'I', format('%I.%I', n.nspname, i.relname), " + ONE('pg_get_indexdef(i.oid)') + " FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_namespace n ON n.oid=i.relnamespace WHERE " + NS + " AND " + NOT_EXT('pg_class', 'x.indrelid') + ";",
  "SELECT 'V', format('%I.%I', n.nspname, c.relname), " + ONE('pg_get_viewdef(c.oid)') + " FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('v','m') AND " + NS + " AND " + NOT_EXT('pg_class', 'c.oid') + ";",
  "SELECT 'S', format('%I.%I', n.nspname, c.relname), '' FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='S' AND " + NS + " AND " + NOT_EXT('pg_class', 'c.oid') + ";",
  "SELECT 'F', format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)), md5(coalesce(p.prosrc, '') || p.prokind::text || coalesce(pg_get_function_result(p.oid), '') || p.prosecdef::text) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE " + NS + " AND " + NOT_EXT('pg_proc', 'p.oid') + ";",
  "SELECT 'G', format('%I.%I.%I', n.nspname, c.relname, t.tgname), " + ONE('pg_get_triggerdef(t.oid)') + " FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND " + NS + ";",
  "SELECT 'P', format('%I.%I.%I', schemaname, tablename, policyname), permissive, roles::text, cmd, " + ONE("coalesce(qual, '')") + ", " + ONE("coalesce(with_check, '')") + " FROM pg_policies;",
  "SELECT 'R', format('%I.%I', n.nspname, c.relname), c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p') AND (c.relrowsecurity OR c.relforcerowsecurity) AND " + NS + ";",
  "SELECT 'Y', format('%I.%I', n.nspname, t.typname), string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_type t JOIN pg_enum e ON e.enumtypid=t.oid JOIN pg_namespace n ON n.oid=t.typnamespace WHERE " + NS + " GROUP BY 1, 2;",
].join('\n');

// Runs inside the container as user postgres. Exit codes 11-17 name the failed step (STEPS).
export const DRILL_SH = [
  'set -u',
  'mark() { echo "@@MARK $1 $(date +%s.%N)"; }',
  "printf '%s\\n' \"$SNAP_SQL\" > /tmp/snap.sql",
  "snap() { psql \"$1\" -X -q -At -F '|' -v ON_ERROR_STOP=1 -f /tmp/snap.sql; }",
  'echo @@BEFORE',
  'snap "$SRC" || exit 11',
  'mark backup_start',
  'pg_dump "$SRC" -Fc --lock-wait-timeout=60s -f /tmp/drill.dump || exit 12',
  'mark backup_end',
  'echo "@@BYTES $(stat -c %s /tmp/drill.dump)"',
  'pg_dumpall -d "$SRC" -l "$DRILL_DB" --roles-only --no-role-passwords -f /tmp/roles.sql || exit 13',
  'initdb -D /tmp/pg -U postgres -A trust > /dev/null || exit 14',
  "pg_ctl -D /tmp/pg -o \"-c listen_addresses='' -k /tmp\" -l /tmp/pg.log -w start > /dev/null || exit 15",
  'psql "host=/tmp user=postgres dbname=postgres" -X -q -f /tmp/roles.sql > /dev/null 2>&1',
  'createdb -h /tmp -U postgres drill || exit 15',
  'mark restore_start',
  'pg_restore -h /tmp -U postgres -d drill -j 2 /tmp/drill.dump 2> /tmp/restore.err',
  'mark restore_end',
  'echo @@RESTORE_ERRORS',
  "grep -E '^pg_restore: (error|warning: errors ignored)' /tmp/restore.err | head -30",
  'echo @@END_ERRORS',
  'echo @@AFTER',
  'snap "$SRC" || exit 16',
  'echo @@RESTORED',
  'snap "host=/tmp user=postgres dbname=drill" || exit 17',
  'echo @@DONE',
].join('\n');

const STEPS = { 11: 'snapshot of the source', 12: 'pg_dump', 13: 'roles dump', 14: 'initdb', 15: 'start of the temporary server', 16: 'second snapshot of the source', 17: 'snapshot of the restored copy' };

function docker(args, opts = {}) {
  return spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 10 * 60 * 1000, ...opts });
}

/** Age in seconds of the newest Fly volume snapshot (the platform backup layer under the database app), or null. */
export function newestSnapshotAge(snapshots, now = Date.now()) {
  const times = snapshots.filter((s) => s.status === 'created').map((s) => Date.parse(s.created_at)).filter(Number.isFinite);
  return times.length ? Math.round((now - Math.max(...times)) / 1000) : null;
}

function platformBackup(app) {
  const token = process.env.FLY_API_TOKEN ?? process.env.FLY_ORG_TOKEN;
  if (!app || !token) return { note: 'Fly volume snapshots not checked (no fly_app, or no FLY_API_TOKEN/FLY_ORG_TOKEN)' };
  const env = { ...process.env, FLY_API_TOKEN: token };
  const fly = (args) => {
    const r = spawnSync('fly', args, { encoding: 'utf8', env, timeout: 120000 });
    if (r.status !== 0) throw new Error('fly ' + args.slice(0, 3).join(' ') + ' failed: ' + String(r.stderr ?? '').slice(-200));
    return JSON.parse(r.stdout);
  };
  const vols = fly(['volumes', 'list', '-a', app, '--json']).filter((v) => v.attached_machine_id);
  const snaps = vols.flatMap((v) => fly(['volumes', 'snapshots', 'list', v.id, '--json']));
  return { age_seconds: newestSnapshotAge(snaps), snapshots: snaps.length, retention_days: snaps[0]?.retention_days ?? null };
}

function sweepStale(report) {
  const r = docker(['ps', '-a', '--format', '{{json .}}']);
  if (r.status !== 0) throw new Error('docker ps failed: ' + String(r.stderr).slice(-200));
  const rows = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  for (const name of staleDrillContainers(rows)) {
    docker(['rm', '-f', name]);
    report.problems.push('removed stale drill container ' + name + ' left by an earlier run');
  }
}

/** Removes the drill container whatever happened (a timeout kills the docker client, not the container) and checks it is gone. */
function removeContainer(name) {
  docker(['rm', '-f', name]);
  const left = docker(['ps', '-a', '-q', '--filter', 'name=^/' + name + '$']);
  if (left.status !== 0 || left.stdout.trim()) throw new Error('container ' + name + ' still present');
}

export async function drillPg(target) {
  const url = process.env[target.url_env];
  const { host, database } = describeUrl(url);
  const report = { name: target.name, kind: 'pg', database, host, ok: false, problems: [] };
  if (!url) { report.problems.push(target.url_env + ' is not set (kit request-tracking, RT-1231)'); return report; }
  assertScratchDocker(process.env.DOCKER_HOST);
  // pg_dumpall ignores the database of the connection string (-l names it): pg_hba may only allow the drill role there.
  const env = { ...process.env, SRC: url, DRILL_DB: database, SNAP_SQL: SNAPSHOT_SQL, PGAPPNAME: 'rt-backup-drill' };
  const started = Date.now();
  const name = PREFIX + target.name.replace(/[^a-z0-9-]/gi, '') + '-' + started;
  try {
    try { sweepStale(report); } catch (e) { report.problems.push('stale sweep failed: ' + String(e.message).slice(0, 200)); }
    const probe = docker(['run', '--rm', '--network', 'host', '-e', 'SRC', '-e', 'PGAPPNAME', 'postgres:17', 'bash', '-c', 'psql "$SRC" -X -Atq -c "SHOW server_version_num"'], { env });
    if (probe.status !== 0) throw new Error('cannot reach the source: ' + redact(probe.stderr, url).slice(-300));
    report.server_version_num = Number(probe.stdout.trim());
    report.image = pgImage(report.server_version_num);
    const run = docker(['run', '--rm', '--name', name, '--network', 'host', '--user', 'postgres', '-e', 'SRC', '-e', 'DRILL_DB', '-e', 'SNAP_SQL', '-e', 'PGAPPNAME', report.image, 'bash', '-c', DRILL_SH], { env, timeout: DRILL_TIMEOUT_MS });
    const s = splitDrillOutput(run.stdout);
    if (!s.done) {
      const step = STEPS[run.status] ?? (run.error ? String(run.error.message) : 'exit ' + (run.status ?? run.signal));
      throw new Error('drill container stopped at ' + step + ': ' + redact(run.stderr, url).replace(/\s+/g, ' ').slice(-400));
    }
    const before = parsePgSnapshot(s.before);
    const after = parsePgSnapshot(s.after);
    const restored = parsePgSnapshot(s.restored);
    report.backup_seconds = Math.round((s.marks.backup_end - s.marks.backup_start) * 10) / 10;
    report.backup_bytes = s.bytes;
    report.restore_seconds = Math.round((s.marks.restore_end - s.marks.restore_start) * 10) / 10;
    report.rto_seconds = Math.round((Date.now() - started) / 100) / 10;
    report.rpo_seconds_backup = Math.round(Date.now() / 1000 - s.marks.backup_start);
    report.tables = Object.keys(restored.tables).length;
    report.rows = Object.values(restored.tables).reduce((a, b) => a + b, 0);
    report.objects = restored.objects;
    report.problems.push(...s.restoreErrors.map((l) => 'restore: ' + redact(l, url).slice(0, 300)));
    report.problems.push(...compareSnapshots(before, after, restored));
    if (before.digest !== restored.digest && after.digest !== restored.digest) report.schema_diff = shapeDiff(after, restored);
    try {
      const pb = platformBackup(target.fly_app);
      report.platform_backup = pb;
      report.rpo_note = pb.age_seconds == null
        ? 'RPO of the production backups unknown here: ' + (pb.note ?? 'no volume snapshot found')
        : 'Production RPO = age of the newest Fly volume snapshot (' + Math.round(pb.age_seconds / 3600) + ' h now; daily, kept ' + pb.retention_days + ' days); this drill made and restored a fresh pg_dump.';
    } catch (e) {
      report.rpo_note = 'Fly volume snapshots not readable: ' + String(e.message).slice(0, 200);
    }
    report.ok = report.problems.every((p) => p.startsWith('removed stale drill container'));
  } catch (e) {
    report.problems.push(redact(e.message ?? e, url));
  } finally {
    try {
      removeContainer(name);
      report.cleanup = 'drill container and its data removed';
    } catch (e) {
      report.ok = false;
      report.cleanup = 'FAILED';
      report.problems.push('cleanup failed, run docker rm -f ' + name + ' on the scratch host: ' + e.message);
    }
  }
  return report;
}
