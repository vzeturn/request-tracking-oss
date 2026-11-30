import { describe, expect, it } from 'vitest';

// scripts/backup-drill-pg.mjs and backup-drill-compare.mjs are plain ESM without types.
const pg: any = await import('../scripts/backup-drill-pg.mjs');
const cmp: any = await import('../scripts/backup-drill-compare.mjs');

describe('Postgres drill helpers (RT-1169)', () => {
  it('restores with the major version of the source server', () => {
    expect(pg.pgImage(180006)).toBe('postgres:18');
    expect(pg.pgImage('160016')).toBe('postgres:16');
    expect(() => pg.pgImage(120005)).toThrow(/unsupported/);
    expect(() => pg.pgImage('x')).toThrow(/unsupported/);
  });

  it('runs only on a remote scratch Docker host, never on a local daemon', () => {
    expect(() => pg.assertScratchDocker(undefined)).toThrow(/DOCKER_HOST/);
    expect(() => pg.assertScratchDocker('')).toThrow(/DOCKER_HOST/);
    expect(() => pg.assertScratchDocker('unix:///var/run/docker.sock')).toThrow(/scratch/);
    expect(() => pg.assertScratchDocker('tcp://127.0.0.1:2375')).not.toThrow();
  });

  it('parses a snapshot: exact counts per table, shape lines order-free, noise ignored', () => {
    const a = pg.parsePgSnapshot('T|public.a|5\nC|public.a.id|integer|t|\nK|public.a.a_pkey|PRIMARY KEY (id)\n\nNOTICE: x\n');
    const b = pg.parsePgSnapshot('K|public.a.a_pkey|PRIMARY KEY (id)\nT|public.a|5\nC|public.a.id|integer|t|\n');
    expect(a.tables).toEqual({ 'public.a': 5 });
    expect(a.digest).toBe(b.digest);
    expect(a.objects).toBe(2);
    expect(pg.parsePgSnapshot('T|public.a|5\nC|public.a.id|bigint|t|').digest).not.toBe(a.digest);
  });

  it('treats the re-deparsed form of an IN list on a varchar column as the same schema', () => {
    const src = "K|app.t.t_status_check|CHECK (((status)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[])))";
    const res = "K|app.t.t_status_check|CHECK (((status)::text = ANY (ARRAY[('a'::character varying)::text, ('b'::character varying)::text])))";
    expect(pg.parsePgSnapshot(src).digest).toBe(pg.parsePgSnapshot(res).digest);
    expect(pg.parsePgSnapshot(src).digest).not.toBe(pg.parsePgSnapshot(src.replace("'b'", "'c'")).digest);
  });

  it('lists the shape lines only one side has', () => {
    const src = pg.parsePgSnapshot('C|public.a.id|integer|t|\nK|public.a.a_pkey|PRIMARY KEY (id)');
    const res = pg.parsePgSnapshot('C|public.a.id|integer|t|\nK|public.a.a_pkey|UNIQUE (id)');
    expect(pg.shapeDiff(src, res)).toEqual(['-K|public.a.a_pkey|PRIMARYKEYid', '+K|public.a.a_pkey|UNIQUEid']);
    expect(pg.shapeDiff(src, src)).toEqual([]);
  });

  it('splits the container output into the three snapshots, timings and restore errors', () => {
    const out = [
      '@@BEFORE', 'T|public.a|5', '@@MARK backup_start 100.5', '@@MARK backup_end 102.0', '@@BYTES 2048',
      '@@MARK restore_start 103.0', '@@MARK restore_end 107.5', '@@RESTORE_ERRORS',
      'pg_restore: error: could not execute query: ERROR:  extension "x" is not available', '@@END_ERRORS',
      '@@AFTER', 'T|public.a|6', '@@RESTORED', 'T|public.a|5', '@@DONE',
    ].join('\n');
    const s = pg.splitDrillOutput(out);
    expect(s.before).toBe('T|public.a|5');
    expect(s.after).toBe('T|public.a|6');
    expect(s.restored).toBe('T|public.a|5');
    expect(s.marks).toEqual({ backup_start: 100.5, backup_end: 102, restore_start: 103, restore_end: 107.5 });
    expect(s.bytes).toBe(2048);
    expect(s.restoreErrors).toEqual(['pg_restore: error: could not execute query: ERROR:  extension "x" is not available']);
    expect(s.done).toBe(true);
    expect(pg.splitDrillOutput('@@BEFORE\nT|public.a|5').done).toBe(false);
  });

  it('never lets a connection string or its password through', () => {
    const url = 'postgresql://rt_drill_ro:s3cretpass@db.internal:5432/app';
    const text = 'psql: error: invalid URI "postgresql://rt_drill_ro:s3cretpass@db.internal:5432/app" and s3cretpass again';
    const red = pg.redact(text, url);
    expect(red).not.toMatch(/s3cretpass/);
    expect(red).toMatch(/<url>/);
  });

  it('names the database and host of a URL without its password', () => {
    expect(pg.describeUrl('postgresql://u:p-x@db.internal:5432/mm_app')).toEqual({ host: 'db.internal', database: 'mm_app' });
  });

  it('takes the platform RPO from the newest finished volume snapshot', () => {
    const now = Date.parse('2026-11-27T14:20:00Z');
    const snaps = [
      { created_at: '2026-11-25T14:20:00Z', status: 'created' },
      { created_at: '2026-11-26T14:20:00Z', status: 'created' },
      { created_at: '2026-11-27T14:19:00Z', status: 'pending' },
    ];
    expect(pg.newestSnapshotAge(snaps, now)).toBe(86400);
    expect(pg.newestSnapshotAge([], now)).toBeNull();
  });

  it('sweeps only its own containers older than three hours', () => {
    const now = Date.parse('2026-11-27T12:00:00Z');
    const rows = [
      { Names: 'rt-drill-pg-checkin-1', CreatedAt: '2026-11-27 07:00:00 +0000 UTC' },
      { Names: 'rt-drill-pg-einv-2', CreatedAt: '2026-11-27 11:30:00 +0000 UTC' },
      { Names: 'someone-else', CreatedAt: '2026-11-20 07:00:00 +0000 UTC' },
    ];
    expect(pg.staleDrillContainers(rows, now)).toEqual(['rt-drill-pg-checkin-1']);
  });
});

describe('snapshot comparison shared by the SQL adapters (RT-1169)', () => {
  it('accepts counts between the live counts and flags table, schema and row differences', () => {
    const before = { tables: { 'public.a': 5 }, digest: 'd' };
    const after = { tables: { 'public.a': 7 }, digest: 'd' };
    expect(cmp.compareSnapshots(before, after, { tables: { 'public.a': 6 }, digest: 'd' })).toEqual([]);
    expect(cmp.compareSnapshots(before, after, { tables: { 'public.a': 8 }, digest: 'd' }).join()).toMatch(/rows of public.a/);
    expect(cmp.compareSnapshots(before, after, { tables: {}, digest: 'd' }).join()).toMatch(/table list differs/);
    expect(cmp.compareSnapshots(before, after, { tables: { 'public.a': 5 }, digest: 'x' }).join()).toMatch(/schema digest differs/);
  });
});
