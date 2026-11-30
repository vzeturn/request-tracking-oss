import { describe, expect, it } from 'vitest';

// scripts/backup-drill-mssql.mjs is plain ESM without types.
const m: any = await import('../scripts/backup-drill-mssql.mjs');

describe('SQL Server drill verdicts (RT-1169)', () => {
  it('only CT_* databases may be touched', () => {
    expect(() => m.assertCtDatabase('CT_COMPAT_FO')).not.toThrow();
    expect(() => m.assertCtDatabase('SEA_FO')).toThrow();
    expect(() => m.assertCtDatabase("CT_X'; DROP DATABASE master;--")).toThrow();
  });
  it('reaches the server through a local fly proxy, or over the Fly private network from the scratch host', () => {
    expect(m.sqlEndpoint('')).toEqual({ server: 'host.docker.internal,14330', dockerArgs: [], localProxy: true });
    expect(m.sqlEndpoint('unix:///Users/x/.orbstack/run/docker.sock')).toMatchObject({ localProxy: true });
    expect(m.sqlEndpoint('tcp://127.0.0.1:2375')).toEqual({ server: 'sea-pms-ct-proxy.flycast,1433', dockerArgs: ['--network', 'host'], localProxy: false });
  });
  it('parses a snapshot and ignores the order of shape lines', () => {
    const a = m.parseSnapshot('T|dbo.a|5\nC|dbo.a.id|int|4|0\nM|dbo.p|AB\n');
    const b = m.parseSnapshot('M|dbo.p|AB\nC|dbo.a.id|int|4|0\nT|dbo.a|5\n');
    expect(a.tables).toEqual({ 'dbo.a': 5 });
    expect(a.digest).toBe(b.digest);
    expect(a.objects).toBe(2);
  });
  it('flags a changed row count, a missing table and a schema change', () => {
    const base = m.parseSnapshot('T|dbo.a|5\nC|dbo.a.id|int|4|0');
    expect(m.compareMssql(base, base, base)).toEqual([]);
    expect(m.compareMssql(base, base, m.parseSnapshot('T|dbo.a|4\nC|dbo.a.id|int|4|0')).join()).toMatch(/rows of dbo.a/);
    expect(m.compareMssql(base, base, m.parseSnapshot('C|dbo.a.id|int|4|0')).join()).toMatch(/table list differs/);
    expect(m.compareMssql(base, base, m.parseSnapshot('T|dbo.a|5\nC|dbo.a.id|bigint|8|0')).join()).toMatch(/schema digest differs/);
  });
});
