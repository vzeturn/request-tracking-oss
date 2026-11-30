import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module without types
import { checkMigrationSql, flyPreflight, gradualSpecs, needsFullDeploy, parseUploadedVersion, stableWorkerVersion, summarizeProbe, versionOverride } from '../scripts/bluegreenCore.mjs';

const ready = { path: '/health/ready', interval: '15s' };

describe('flyPreflight', () => {
  it('passes a no-volume bluegreen app with a readiness check', () => {
    const r = flyPreflight({ app: 'a', kill_timeout: '30s', deploy: { strategy: 'bluegreen' }, http_service: { checks: [ready] } });
    expect(r).toMatchObject({ ok: true, problems: [], warnings: [] });
    expect(r.checks).toEqual(['http /health/ready']);
  });
  it('refuses rolling, a volume and a config with no health check', () => {
    const r = flyPreflight({ app: 'a', mounts: [{ source: 'data', destination: '/data' }], http_service: {} });
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/strategy is "rolling"/);
    expect(r.problems.join('\n')).toMatch(/\[mounts\] data/);
    expect(r.problems.join('\n')).toMatch(/no health check/);
  });
  it('reads a single [mounts] table, services checks and top-level checks', () => {
    expect(flyPreflight({ deploy: { strategy: 'bluegreen' }, mounts: { source: 'hubdata' }, checks: { alive: { type: 'http', path: '/x' } } }).problems)
      .toEqual([expect.stringMatching(/\[mounts\] hubdata/)]);
    const r = flyPreflight({ kill_timeout: '30s', deploy: { strategy: 'bluegreen' }, services: [{ tcp_checks: [{}], http_checks: [{ path: '/readyz' }] }] });
    expect(r).toMatchObject({ ok: true, warnings: [] });
    expect(r.checks).toEqual(['http /readyz', 'tcp']);
  });
  it('warns on a liveness-only check and a missing kill_timeout without failing', () => {
    const r = flyPreflight({ deploy: { strategy: 'bluegreen' }, http_service: { checks: [{ path: '/healthz' }] } });
    expect(r.ok).toBe(true);
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings.join('\n')).toMatch(/readiness/);
    expect(r.warnings.join('\n')).toMatch(/kill_timeout/);
  });
});

describe('checkMigrationSql', () => {
  const bad = (sql: string): string[] => checkMigrationSql(sql).violations;
  it('accepts additive changes', () => {
    const sql = `CREATE TABLE t (id bigint PRIMARY KEY);
      ALTER TABLE t ADD COLUMN note text;
      ALTER TABLE t ADD COLUMN n int NOT NULL DEFAULT 0;
      ALTER TABLE t ADD COLUMN id2 bigint GENERATED ALWAYS AS IDENTITY NOT NULL;
      ALTER TABLE t ADD CONSTRAINT c CHECK (note IS NOT NULL) NOT VALID;
      ALTER TABLE t ALTER COLUMN note DROP NOT NULL;
      ALTER TABLE t DROP CONSTRAINT old_c;
      DROP INDEX IF EXISTS t_old_idx; DROP TRIGGER IF EXISTS trg ON t; DROP POLICY p ON t;
      ALTER TYPE kind ADD VALUE 'x';
      CREATE INDEX CONCURRENTLY t_note ON t (note);
      INSERT INTO t (note) VALUES ('DROP TABLE t; RENAME TO x');`;
    expect(checkMigrationSql(sql)).toEqual({ violations: [], marker: null, safe: true });
  });
  it('rejects drops, renames, retypes, NOT NULL and TRUNCATE', () => {
    expect(bad('DROP TABLE t;')).toEqual(['DROP TABLE/SCHEMA/TYPE/DOMAIN/SEQUENCE']);
    expect(bad('ALTER TABLE t DROP COLUMN c;')).toEqual(['DROP COLUMN']);
    expect(bad('ALTER TABLE t DROP c;')).toEqual(['DROP COLUMN']);
    expect(bad('ALTER TABLE t RENAME COLUMN a TO b;')).toEqual(['RENAME']);
    expect(bad('ALTER TABLE t RENAME TO t2;')).toEqual(['RENAME']);
    expect(bad('ALTER TABLE t ALTER COLUMN c TYPE bigint;')).toEqual(['ALTER COLUMN TYPE']);
    expect(bad('ALTER TABLE t ALTER COLUMN c SET DATA TYPE bigint;')).toEqual(['ALTER COLUMN TYPE']);
    expect(bad('ALTER TABLE t ALTER COLUMN c SET NOT NULL;')).toEqual(['SET NOT NULL']);
    expect(bad('ALTER TABLE t ADD COLUMN c int NOT NULL;')).toEqual(['ADD COLUMN NOT NULL without DEFAULT']);
    expect(bad('ALTER TABLE t ADD COLUMN a int NOT NULL DEFAULT 1, ADD COLUMN b int NOT NULL;')).toEqual(['ADD COLUMN NOT NULL without DEFAULT']);
    expect(bad('TRUNCATE t;')).toEqual(['TRUNCATE']);
  });
  it('flags the SQLite table rebuild and accepts it with the marker', () => {
    const rebuild = 'CREATE TABLE t_new (id INTEGER);\nINSERT INTO t_new SELECT id FROM t;\nDROP TABLE t;\nALTER TABLE t_new RENAME TO t;';
    expect(bad(rebuild)).toEqual(['DROP TABLE/SCHEMA/TYPE/DOMAIN/SEQUENCE', 'RENAME']);
    const marked = checkMigrationSql(`-- bluegreen-unsafe: rebuild keeps every column; deploy in the 02:00 window\n${rebuild}`);
    expect(marked).toMatchObject({ safe: true, marker: 'rebuild keeps every column; deploy in the 02:00 window' });
    expect(marked.violations).toHaveLength(2);
  });
  it('allows a view or function that the same file creates again, not a plain drop', () => {
    expect(bad('DROP VIEW IF EXISTS v_open; CREATE VIEW v_open AS SELECT 1;')).toEqual([]);
    expect(bad('DROP FUNCTION f(int); CREATE OR REPLACE FUNCTION f(bigint) RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;')).toEqual([]);
    expect(bad('DROP MATERIALIZED VIEW mv;')).toEqual(['DROP VIEW/FUNCTION mv']);
  });
  it('ignores keywords in comments', () => {
    expect(bad('-- DROP TABLE t\n/* RENAME TO x */ CREATE TABLE y (id int);')).toEqual([]);
  });
});

describe('summarizeProbe', () => {
  it('reports no outage when every sample answered below 400', () => {
    const s = [200, 200, 301, 200].map((status, i) => ({ at: i * 1000, ok: true, status }));
    expect(summarizeProbe(s, 1000)).toEqual({ samples: 4, failed: 0, outages: 0, longest_outage_ms: 0, first_failure_at: null, failures: {} });
  });
  it('measures the longest run of failed samples', () => {
    const s = [
      { at: 0, ok: true, status: 200 }, { at: 1000, ok: false, status: 502 }, { at: 2000, ok: false, error: 'TimeoutError' },
      { at: 3000, ok: false, status: 502 }, { at: 4000, ok: true, status: 200 }, { at: 5000, ok: false, status: 503 }, { at: 6000, ok: true, status: 200 },
    ];
    expect(summarizeProbe(s, 1000)).toEqual({
      samples: 7, failed: 4, outages: 2, longest_outage_ms: 3000, first_failure_at: new Date(1000).toISOString(),
      failures: { 502: 2, 503: 1, TimeoutError: 1 },
    });
  });
});

describe('Worker gradual deploy helpers', () => {
  const v1 = '11111111-1111-4111-8111-111111111111';
  const v2 = '22222222-2222-4222-8222-222222222222';
  it('reads the uploaded version id', () => {
    expect(parseUploadedVersion(`Uploaded request-tracking (3.2 sec)\nWorker Version ID: ${v2}\nVersion Preview URL: x`)).toBe(v2);
    expect(parseUploadedVersion('nothing here')).toBeNull();
  });
  it('finds the single version serving all traffic, refusing an unfinished split', () => {
    const full = { created_on: '2026-11-26T00:00:00Z', versions: [{ version_id: v1, percentage: 100 }] };
    const split = { created_on: '2026-11-27T00:00:00Z', versions: [{ version_id: v2, percentage: 10 }, { version_id: v1, percentage: 90 }] };
    expect(stableWorkerVersion([full])).toEqual({ version: v1, reason: '' });
    expect(stableWorkerVersion([full, split]).version).toBeNull();
    expect(stableWorkerVersion([full, split]).reason).toMatch(/splits traffic between 2 versions/);
    expect(stableWorkerVersion([]).version).toBeNull();
  });
  it('builds the split and the override header', () => {
    expect(gradualSpecs(v2, v1, 10)).toEqual([`${v2}@10%`, `${v1}@90%`]);
    expect(() => gradualSpecs(v2, v1, 100)).toThrow(/1 to 99/);
    expect(() => gradualSpecs(v2, v2, 10)).toThrow(/same version/);
    expect(versionOverride('request-tracking', v2)).toBe(`request-tracking="${v2}"`);
  });
  it('recognises the Durable Object lifecycle refusal of a version upload', () => {
    expect(needsFullDeploy('Version upload failed. You attempted to upload a version of a Worker that includes a Durable Object migration')).toBe(true);
    expect(needsFullDeploy('Authentication error [code: 10000]')).toBe(false);
  });
});
