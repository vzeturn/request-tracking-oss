import { describe, expect, it } from 'vitest';
import { COMPAT_SETTING, ingestCompat } from '../src/services/compatIngest';
import { missingReport } from '../scripts/pms-compat-nightly.mjs';
import { testEnv } from './d1';

const defer = (w: Promise<unknown>) => { void w; };
const mismatch = (fingerprint = 'abc123') => ({
  schema: 'sea-pms.compat/v1', status: 'mismatch', summary: { compared: 10, matched: 8, matchRatio: 0.8 },
  alert: { shouldOpen: true, kind: 'mismatch', severity: 'high', fingerprint, title: 'PMS vs SEA compat: 1 scenario(s) differ (rate.daily-code)', body: ['status=mismatch match_ratio=0.8', '- rate.daily-code: 2 diff(s)'] },
});

async function env() {
  const e = testEnv({ COMPAT_PROJECT: 'sea-pms' });
  await e.DB.prepare("INSERT INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES ('sea-pms', 'Acme PMS', 'acme', '', '~/x', 1, 2, '2026-11-01T00:00:00.000Z')").run();
  return e;
}

describe('ingestCompat', () => {
  it('rejects a body that is not a compat report', async () => {
    await expect(ingestCompat(await env(), defer, { status: 'pass' })).rejects.toThrow();
  });
  it('accepts only the schema of the project COMPAT_PROJECT names', async () => {
    await expect(ingestCompat(await env(), defer, { ...mismatch(), schema: 'shop-api.compat/v1' })).rejects.toThrow('Not a sea-pms.compat/v1 report.');
  });
  it('refuses every report with a clear error while COMPAT_PROJECT is unset', async () => {
    await expect(ingestCompat(testEnv({}), defer, mismatch())).rejects.toThrow(/COMPAT_PROJECT chưa được đặt/);
  });
  it('writes the alert with the deployment texts, or neutral ones', async () => {
    const e = testEnv({ COMPAT_PROJECT: 'shop-api', COMPAT_ALERT_INTRO: 'Intro of the site.', COMPAT_RERUN_HINT: 'Rerun hint of the site.' });
    await e.DB.prepare("INSERT INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES ('shop-api', 'Shop', 'sr', '', '~/x', 1, 2, '2026-11-01T00:00:00.000Z')").run();
    const r = await ingestCompat(e, defer, { ...mismatch(), schema: 'shop-api.compat/v1', alert: { ...mismatch().alert, title: '' } });
    expect(r.filed?.created).toBe(true);
    const row = await e.DB.prepare("SELECT title, description FROM requests WHERE project_id = 'shop-api' ORDER BY id DESC LIMIT 1").first<{ title: string; description: string }>();
    expect(row?.title).toContain('Báo cáo tương thích: lệch');
    expect(row?.description).toContain('Intro of the site.');
    expect(row?.description).toContain('Rerun hint of the site.');
  });
  it('opens one request for a mismatch and dedupes the same fingerprint the next night', async () => {
    const e = await env();
    const a = await ingestCompat(e, defer, mismatch());
    expect(a.filed?.created).toBe(true);
    const b = await ingestCompat(e, defer, mismatch(), Date.now() + 86_400_000);
    expect(b.filed?.created).toBe(false);
    expect(b.filed?.request).toBe(a.filed?.request);
    const c = await ingestCompat(e, defer, mismatch('other99'));
    expect(c.filed?.created).toBe(true);
  });
  it('files nothing for a pass but records the run', async () => {
    const e = await env();
    const r = await ingestCompat(e, defer, { schema: 'sea-pms.compat/v1', status: 'pass', summary: { compared: 5, matched: 5, matchRatio: 1 }, alert: { shouldOpen: false } });
    expect(r.filed).toBeNull();
    expect(await e.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(COMPAT_SETTING).first<string>('value')).toContain('"pass"');
  });
  it('turns a missing job report into an error report the hub files', async () => {
    const e = await env();
    const r = await ingestCompat(e, defer, missingReport(2));
    expect(r.filed?.created).toBe(true);
  });
});
