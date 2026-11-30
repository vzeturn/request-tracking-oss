import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module without types
import { checkMigrationSql } from '../scripts/bluegreenCore.mjs';

// RT-1360 (ADR 0153): a gradual Worker deploy runs the old and the new version on one D1 at once, so every migration after
// the baseline must be expand-only (rule 3 of docs/deploy-bluegreen.md) or say why not with "-- bluegreen-unsafe: <reason>"
// and ship with pnpm run deploy -- --full-deploy. Migrations up to the baseline shipped before gradual deploys.
const BASELINE = 138;
const dir = new URL('../migrations/', import.meta.url);
const files = readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f));

describe('D1 migrations stay usable by the version still serving', () => {
  it('finds the migrations directory', () => {
    expect(files.some((f) => Number(f.slice(0, 4)) === BASELINE)).toBe(true);
  });

  it.each(files.filter((f) => Number(f.slice(0, 4)) > BASELINE).map((f) => [f]))('%s is expand-only or marked', (f) => {
    const result = checkMigrationSql(readFileSync(new URL(f, dir), 'utf8'));
    expect(result.safe, `${f}: ${result.violations.join(', ')}`).toBe(true);
  });
});
