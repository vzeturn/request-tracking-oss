// SQL Server adapter of the weekly restore drill (RT-1169): full backup of a database on the Fly cloud-test SQL Server,
// restore under a temporary name on the same instance, DBCC CHECKDB, compare tables/row counts/columns/module hashes,
// measure RTO + RPO, drop the temporary database. Client: sqlcmd (mssql-tools18) inside a docker image, nothing is
// installed on the host. Credentials come from the environment (kit sea-pms: CLOUD_TEST_SQL_USER/PASSWORD,
// FLY_API_TOKEN_SEA_PMS_CT_PROXY) and are never printed or put on a command line.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { compareSnapshots } from './backup-drill-compare.mjs';

const IMAGE = process.env.DRILL_SQLCMD_IMAGE ?? 'mcr.microsoft.com/mssql/server:2022-latest';
const PORT = Number(process.env.DRILL_SQL_PORT ?? 14330);
const BACKUP_DIR = '/var/opt/mssql/data';
/** The cloud-test relay's address on the Fly private network of the hub's org, where the scratch Docker host also lives. */
const FLYCAST_SERVER = 'sea-pms-ct-proxy.flycast,1433';
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Only CT_* databases may be touched: SEA_* and sa are off limits on the shared cloud-test server. */
export function assertCtDatabase(name) {
  if (!/^CT_[A-Za-z0-9_]+$/.test(name)) throw new Error('refused: ' + name + ' is not a CT_* database');
}

/** Rows of "kind|key|value" lines -> {tables: {name: rows}, shape: digest of columns and module hashes}. */
export function parseSnapshot(text) {
  const tables = {};
  const shape = [];
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const [kind, key, ...rest] = line.split('|');
    if (kind === 'T') tables[key] = Number(rest[0]);
    else if (kind === 'C' || kind === 'M') shape.push(line);
  }
  shape.sort();
  return { tables, digest: createHash('sha256').update(shape.join('\n')).digest('hex'), objects: shape.length };
}

export const compareMssql = compareSnapshots;

/**
 * Where sqlcmd reaches the cloud-test SQL Server. Local Docker (the iMac): through `fly proxy` on PORT, seen from the
 * container as host.docker.internal. The remote scratch host (DOCKER_HOST=tcp://..., rt-docker-host, which a cloud session
 * uses): host networking straight to the relay's flycast address, since a proxy on the caller is not reachable from there.
 */
export function sqlEndpoint(dockerHost = '') {
  if (/^tcp:\/\//.test(dockerHost)) return { server: FLYCAST_SERVER, dockerArgs: ['--network', 'host'], localProxy: false };
  return { server: 'host.docker.internal,' + PORT, dockerArgs: [], localProxy: true };
}

function sqlcmd(query, db = 'master', timeoutMs = 20 * 60 * 1000) {
  const { server, dockerArgs } = sqlEndpoint(process.env.DOCKER_HOST);
  const args = ['run', '--rm', ...dockerArgs, '-e', 'SQLCMDPASSWORD', IMAGE, '/opt/mssql-tools18/bin/sqlcmd',
    '-S', server, '-U', process.env.CLOUD_TEST_SQL_USER, '-C', '-l', '90', '-b', '-h', '-1', '-W', '-s', '|', '-d', db, '-Q', 'SET NOCOUNT ON; ' + query];
  // -e NAME without a value: docker takes the password from our environment, it is never on a command line
  process.env.SQLCMDPASSWORD = process.env.CLOUD_TEST_SQL_PASSWORD;
  for (let attempt = 0; ; attempt++) {
    const r = spawnSync('docker', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
    const out = (r.stdout ?? '') + (r.stderr ?? '');
    if (r.status === 0) return out.split('\n').filter((l) => !/^(SQL Server 20\d\d will run|This container is running|To learn more visit)/.test(l)).join('\n');
    // the first connection after idle is often closed while SQL Server boots (cloud-test runbook): retry
    if (attempt < 4 && /closed|timeout|TCP Provider|Login timeout/i.test(out)) { sleep(15000); continue; }
    throw new Error('sqlcmd failed: ' + out.slice(-500).replace(/\s+/g, ' '));
  }
}

// Columns, not string concatenation: catalog and database collations differ (Msg 451) and sqlcmd -s '|' joins the columns.
const SNAPSHOT_SQL = `
SELECT 'T', s.name+N'.'+t.name COLLATE DATABASE_DEFAULT, SUM(p.row_count) FROM sys.dm_db_partition_stats p JOIN sys.tables t ON t.object_id=p.object_id JOIN sys.schemas s ON s.schema_id=t.schema_id WHERE p.index_id IN (0,1) GROUP BY s.name,t.name;
SELECT 'C', s.name+N'.'+o.name+N'.'+c.name COLLATE DATABASE_DEFAULT, ty.name, c.max_length, c.is_nullable FROM sys.columns c JOIN sys.objects o ON o.object_id=c.object_id AND o.type IN ('U','V') JOIN sys.schemas s ON s.schema_id=o.schema_id JOIN sys.types ty ON ty.user_type_id=c.user_type_id WHERE o.is_ms_shipped=0;
SELECT 'M', s.name+N'.'+o.name COLLATE DATABASE_DEFAULT, CONVERT(varchar(64),HASHBYTES('SHA2_256',m.definition),2) FROM sys.sql_modules m JOIN sys.objects o ON o.object_id=m.object_id JOIN sys.schemas s ON s.schema_id=o.schema_id WHERE o.is_ms_shipped=0;`;

function snapshot(db) {
  return parseSnapshot(sqlcmd(SNAPSHOT_SQL, db));
}

/** Starts fly proxy to the cloud-test relay when nothing listens on PORT yet; resolves to a stop function. */
async function ensureProxy() {
  const up = () => new Promise((res) => { const s = net.connect(PORT, '127.0.0.1'); s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); });
  if (await up()) return () => {};
  const token = process.env.FLY_API_TOKEN_SEA_PMS_CT_PROXY;
  if (!token) throw new Error('nothing listens on port ' + PORT + ' and FLY_API_TOKEN_SEA_PMS_CT_PROXY is not set');
  const p = spawn('fly', ['proxy', PORT + ':1433', 'sea-pms-ct-proxy.flycast', '-a', 'sea-pms-ct-proxy'], { stdio: 'ignore', env: { ...process.env, FLY_API_TOKEN: token } });
  for (let i = 0; i < 30 && !(await up()); i++) await new Promise((r) => setTimeout(r, 1000));
  return () => p.kill();
}

export async function drillMssql(target) {
  assertCtDatabase(target.database);
  const started = Date.now();
  const id = new Date().toISOString().slice(0, 10).replace(/-/g, '') + '_' + (started % 100000);
  const tmp = 'CT_RT1169_' + id;
  const bak = BACKUP_DIR + '/CT_RT1169_' + target.name + '.bak'; // fixed name: no shell on the server to delete it, INIT overwrites it
  assertCtDatabase(tmp);
  const report = { name: target.name, kind: 'mssql', database: target.database, tmp_database: tmp, ok: false, problems: [] };
  const stop = sqlEndpoint(process.env.DOCKER_HOST).localProxy ? await ensureProxy() : () => {};
  let created = false;
  try {
    const before = snapshot(target.database);
    const tBackup = Date.now();
    sqlcmd("BACKUP DATABASE [" + target.database + "] TO DISK='" + bak + "' WITH INIT, CHECKSUM, STATS=100");
    report.backup_seconds = (Date.now() - tBackup) / 1000;
    const files = sqlcmd("SELECT name, type_desc FROM sys.master_files WHERE database_id=DB_ID('" + target.database + "')").split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.split('|'));
    const moves = files.map(([n, t], i) => "MOVE '" + n + "' TO '" + BACKUP_DIR + '/' + tmp + '_' + i + (t === 'LOG' ? '.ldf' : '.mdf') + "'").join(', ');
    sqlcmd("RESTORE VERIFYONLY FROM DISK='" + bak + "' WITH CHECKSUM");
    const tRestore = Date.now();
    created = true;
    sqlcmd("RESTORE DATABASE [" + tmp + "] FROM DISK='" + bak + "' WITH CHECKSUM, " + moves + ", STATS=100");
    report.restore_seconds = (Date.now() - tRestore) / 1000;
    sqlcmd("DBCC CHECKDB ([" + tmp + "]) WITH NO_INFOMSGS");
    report.checkdb = 'clean';
    const after = snapshot(target.database);
    const restored = snapshot(tmp);
    report.rto_seconds = Math.round((Date.now() - started) / 100) / 10;
    report.rpo_seconds_backup = Math.round((Date.now() - tBackup) / 1000);
    report.rpo_note = 'No log backups run on the cloud-test server: RPO = age of the last full backup, i.e. one drill interval (7 days weekly).';
    report.tables = Object.keys(restored.tables).length;
    report.rows = Object.values(restored.tables).reduce((a, b) => a + b, 0);
    report.objects = restored.objects;
    report.problems.push(...compareMssql(before, after, restored));
    report.ok = report.problems.length === 0;
  } catch (e) {
    report.problems.push(String(e.message ?? e));
  } finally {
    if (created) {
      try {
        sqlcmd("IF DB_ID('" + tmp + "') IS NOT NULL BEGIN ALTER DATABASE [" + tmp + "] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [" + tmp + "]; END");
        report.cleanup = 'temporary database dropped';
      } catch (e) {
        report.ok = false;
        report.problems.push('cleanup failed, drop ' + tmp + ' by hand: ' + e.message);
        report.cleanup = 'FAILED';
      }
    }
    stop();
  }
  return report;
}
