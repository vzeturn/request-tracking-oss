import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script of the deploy, no type declarations
import { DATABASE, checkMigrations, pendingFrom } from '../scripts/migration-gate.mjs';

/** RT-0728: the deploy refuses a remote D1 that lacks a migration (wrangler d1 migrations list --remote). */

const PENDING = [
  'Migrations to be applied:',
  '┌───────────────────────────────┐',
  '│ name                          │',
  '├───────────────────────────────┤',
  '│ 0105_alert_incident_close.sql │',
  '└───────────────────────────────┘',
].join('\n');
const list = (status: number, stdout: string, stderr = '') => () => ({ status, stdout, stderr });

describe('migration gate', () => {
  it('reads the pending migrations from wrangler output', () => {
    expect(DATABASE).toBe('rt-db');
    expect(pendingFrom('✅ No migrations to apply!')).toEqual([]);
    expect(pendingFrom(PENDING)).toEqual(['0105_alert_incident_close.sql']);
    expect(pendingFrom('something else entirely')).toBeNull();
  });

  it('passes only when the remote D1 has every migration', () => {
    expect(checkMigrations(list(0, '✅ No migrations to apply!'))).toMatchObject({ ok: true, pending: [] });
    const pending = checkMigrations(list(0, PENDING));
    expect(pending).toMatchObject({ ok: false, pending: ['0105_alert_incident_close.sql'] });
    expect(pending.reason).toContain('pnpm db:migrate');
  });

  it('fails closed when the list cannot be read', () => {
    expect(checkMigrations(list(1, '', 'Authentication error'))).toMatchObject({ ok: false });
    expect(checkMigrations(list(1, '', 'Authentication error')).reason).toContain('Authentication error');
    expect(checkMigrations(list(0, 'unexpected wording'))).toMatchObject({ ok: false });
  });
});
