import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// scripts/backup-drill.mjs is plain ESM without types.
const drill: any = await import('../scripts/backup-drill.mjs');

describe('backup drill verdicts (RT-1169)', () => {
  it('accepts a restored count between the live counts taken around the export', () => {
    expect(drill.countsMatch(10, 12, 11)).toBe(true);
    expect(drill.countsMatch(12, 10, 10)).toBe(true);
    expect(drill.countsMatch(10, 12, 9)).toBe(false);
    expect(drill.countsMatch(10, 12, 13)).toBe(false);
  });

  it('digests the schema ignoring whitespace and row order', () => {
    const a = [{ type: 'table', name: 'a', sql: 'CREATE TABLE a (x  INT)' }, { type: 'index', name: 'i', sql: 'CREATE INDEX i ON a(x)' }];
    const b = [{ type: 'index', name: 'i', sql: 'CREATE INDEX i ON a(x)' }, { type: 'table', name: 'a', sql: 'CREATE TABLE a (x INT)' }];
    expect(drill.schemaDigest(a)).toBe(drill.schemaDigest(b));
    expect(drill.schemaDigest(a)).not.toBe(drill.schemaDigest([{ type: 'table', name: 'a', sql: 'CREATE TABLE a (y INT)' }]));
  });

  it('exports only in the quiet hours, 02:00-05:00 GMT+7 (RT-1210)', () => {
    expect(drill.QUIET_HOURS_UTC).toEqual([19, 22]);
    expect(drill.inQuietHours(new Date('2026-11-25T19:00:00Z'))).toBe(true);
    expect(drill.inQuietHours(new Date('2026-11-25T21:59:59Z'))).toBe(true);
    expect(drill.inQuietHours(new Date('2026-11-25T22:00:00Z'))).toBe(false);
    expect(drill.inQuietHours(new Date('2026-11-25T13:24:31Z'))).toBe(false); // the drill that blocked the hub
  });

  it('lists user tables only', () => {
    const rows = [{ type: 'table', name: 'b' }, { type: 'table', name: 'sqlite_sequence' }, { type: 'table', name: '_cf_KV' }, { type: 'index', name: 'i' }, { type: 'table', name: 'a' }];
    expect(drill.userTables(rows)).toEqual(['a', 'b']);
  });

  it('flags a table list, schema or count mismatch', () => {
    const src = { tables: ['a'], counts: { a: 5 }, digest: 'd1' };
    expect(drill.compare(src, src, { tables: ['a'], counts: { a: 5 }, digest: 'd1' })).toEqual([]);
    expect(drill.compare(src, src, { tables: ['a'], counts: { a: 4 }, digest: 'd1' })).toHaveLength(1);
    expect(drill.compare(src, src, { tables: ['a'], counts: { a: 5 }, digest: 'x' })).toHaveLength(1);
    expect(drill.compare(src, src, { tables: [], counts: {}, digest: 'd1' }).length).toBeGreaterThan(0);
  });
});

describe('d1-dump-ordered.py chunking (RT-1169)', () => {
  it('splits a value over D1 statement limit and rebuilds it exactly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dump-test-'));
    const big = "x'y".repeat(30000); // 90 000 characters, with quotes to escape
    writeFileSync(join(dir, 'in.sql'), `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);\nINSERT INTO settings VALUES('k','${big.replace(/'/g, "''")}');\nINSERT INTO settings VALUES('s','small');\n`);
    const r = spawnSync('python3', ['-I', 'scripts/d1-dump-ordered.py', join(dir, 'in.sql'), join(dir, 'out.sql')], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    const out = readFileSync(join(dir, 'out.sql'), 'utf8');
    expect(Math.max(...out.split('\n').map((l) => l.length))).toBeLessThan(100_000);
    const check = spawnSync('python3', ['-I', '-c', `import sqlite3,sys;d=sqlite3.connect(':memory:');d.executescript(open(sys.argv[1]).read());print(d.execute("select length(value) from settings where key='k'").fetchone()[0], d.execute("select value from settings where key='s'").fetchone()[0])`, join(dir, 'out.sql')], { encoding: 'utf8' });
    expect(check.stdout.trim()).toBe('90000 small');
  });

  it('keeps rowids, splits a statement made of several big columns and a blob', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dump-test-'));
    const script = `import sqlite3,sys;d=sqlite3.connect(sys.argv[1]);d.executescript("CREATE TABLE a(v TEXT);CREATE TABLE b(k TEXT PRIMARY KEY,x TEXT,y TEXT,z BLOB);");d.execute("insert into a(rowid,v) values(7,?)",('q'*90000,));d.execute("insert into b values('k',?,?,?)",('a'*59000,'b'*59000,b'\\x00\\x01'*15000));d.commit();open(sys.argv[2],'w').write(chr(10).join(d.iterdump()))`;
    expect(spawnSync('python3', ['-I', '-c', script, join(dir, 'src.db'), join(dir, 'in.sql')], { encoding: 'utf8' }).status).toBe(0);
    expect(spawnSync('python3', ['-I', 'scripts/d1-dump-ordered.py', join(dir, 'in.sql'), join(dir, 'out.sql')], { encoding: 'utf8' }).status).toBe(0);
    const out = readFileSync(join(dir, 'out.sql'), 'utf8');
    expect(Math.max(...out.split('\n').map((l) => Buffer.byteLength(l)))).toBeLessThan(100_000);
    const check = spawnSync('python3', ['-I', '-c', `import sqlite3,sys;d=sqlite3.connect(':memory:');d.executescript(open(sys.argv[1]).read());print(d.execute("select length(v) from a").fetchone()[0], d.execute("select length(x)+length(y)+length(z)+(typeof(z)='blob') from b").fetchone()[0])`, join(dir, 'out.sql')], { encoding: 'utf8' });
    expect(check.stdout.trim()).toBe('90000 148001');
  });
});

describe('d1-dump-ordered.py multi-byte text (RT-1169)', () => {
  it('counts bytes, not characters, when sizing a statement', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dump-test-'));
    writeFileSync(join(dir, 'in.sql'), `CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);\nINSERT INTO t VALUES(1,'${'ệ'.repeat(50000)}');\n`);
    expect(spawnSync('python3', ['-I', 'scripts/d1-dump-ordered.py', join(dir, 'in.sql'), join(dir, 'out.sql')], { encoding: 'utf8' }).status).toBe(0);
    const out = readFileSync(join(dir, 'out.sql'), 'utf8');
    expect(Math.max(...out.split('\n').map((l) => Buffer.byteLength(l)))).toBeLessThan(100_000);
  });
});
