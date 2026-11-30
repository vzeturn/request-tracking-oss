import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { alertText, fileAlert, openIncidents, parseAlert, receiveAlert, setAlertHook, type ParsedAlert } from '../src/services/alertHooks';
import { fingerprintOf, looseText, mergeKeyOf, mergeKeyOfFingerprint } from '../src/services/alertKeys';
import {
  MAINTENANCE_SLOT_MS, OPEN_FACTOR_DEFAULT, OPEN_FACTOR_KEY, OPEN_FACTOR_MAX, QUIET_HOURS_DEFAULT, QUIET_HOURS_KEY, QUIET_HOURS_MIN,
  quietWindows, runAlertMaintenance,
} from '../src/services/alertLifecycle';
import { measureMetric } from '../src/services/goalMetrics';
import { setSetting } from '../src/services/settings';
import { REJUDGE_MS } from '../src/services/signalSweep';
import { act } from '../src/services/workflow';
import { AGENT, OWNER, ctxOf, testEnv } from './d1';

/** RT-0728: alerts of one cause land on one row; rows quiet for the window close; a recurrence reopens them. */

const T0 = Date.parse('2026-11-20T03:00:00Z');
const HOUR = 3600_000;
const defer = (work: Promise<unknown>) => { void work.catch(() => undefined); };
const P = 'pad-order';

/** A plain JSON product alert, parsed the way the hook does it. */
const json = (title: string, text: string, tenant = 't-1', severity = 'warning'): ParsedAlert =>
  parseAlert(alertText({ severity, title, text, tenant }));

interface Row { fingerprint: string; request_id: number; count: number; merge_key: string; merged_into: string; closed_at: string; closed_reason: string }
const rows = async (env: Env, project = P) =>
  (await env.DB.prepare('SELECT fingerprint, request_id, count, merge_key, merged_into, closed_at, closed_reason FROM alert_incidents WHERE project_id = ? ORDER BY first_at, fingerprint')
    .bind(project).all<Row>()).results;
const active = async (env: Env, project = P) => (await rows(env, project)).filter((r) => !r.closed_at);
const requests = async (env: Env) =>
  (await env.DB.prepare('SELECT id, status, description FROM requests ORDER BY id').all<{ id: number; status: string; description: string }>()).results;
const idOf = (code: string | null) => Number(code!.slice(3));
const raw = (env: Env) => (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;

describe('alert keys', () => {
  it('takes case, accents, ids, hashes, times and punctuation out of the loose text', () => {
    const a = looseText('Đồng bộ LỖI: job 3f2a9c1e-77aa-4b1c-9d2e-0a1b2c3d4e5f lúc 2026-11-20T03:00:00Z (19 hóa đơn) 🔴');
    const b = looseText('dong bo loi - job 7b1d22aa-0000-4b1c-9d2e-ffffeeee1111 luc 2026-11-21T04:05:06.120Z, 1,234 hoa don!');
    expect(a).toBe(b);
    expect(a).toBe('dong bo loi job # luc #t#z # hoa don');
  });

  it('builds the kind + object + tenant key and keeps signals and tenants apart', () => {
    const keyed = json('19 invoices pending at VNPT', 'kind: vnpt_backlog\nendpoint: /api/v1/publish/42?token=abc');
    expect(mergeKeyOf(keyed)).toBe('k:vnpt_backlog|/api/v#/publish/#|t-1');
    expect(mergeKeyOf(json('Other wording entirely', 'kind: VNPT_Backlog\nendpoint: /api/v2/publish/7'))).toBe(mergeKeyOf(keyed));
    expect(mergeKeyOf(json('19 invoices pending at VNPT', 'kind: vnpt_backlog\nendpoint: /api/v1/publish/42', 't-2'))).not.toBe(mergeKeyOf(keyed));
    expect(mergeKeyOf(json('19 invoices pending at VNPT', 'kind: misa_backlog\nendpoint: /api/v1/publish/42'))).not.toBe(mergeKeyOf(keyed));
    const signal: ParsedAlert = { severity: 'warning', title: 'x', text: 'y', tenant: 'hcm1', signal: 'System_Health / No Backup' };
    expect(mergeKeyOf(signal)).toBe(fingerprintOf(signal));
  });

  it('rebuilds the key of a row filed before RT-0728 from its fingerprint alone', () => {
    const a = json('Exception 3F2A9C1E-77AA-4B1C-9D2E-0A1B2C3D4E5F waiting for approval', 'Covers 3 invoices.');
    expect(mergeKeyOfFingerprint(fingerprintOf(a))).toBe(mergeKeyOf(a));
    expect(mergeKeyOfFingerprint('signal:system_health/no_backup')).toBe('signal:system_health/no_backup');
  });
});

describe('merging alerts of one cause (A, B)', () => {
  it('A: lands a reworded alert of the same kind + object on one row and counts it there', async () => {
    const env = testEnv();
    const { url } = await setAlertHook(ctxOf(env, AGENT), P, T0);
    const key = url.split('/').pop()!;
    const post = (title: string, at: number) => receiveAlert(env, P, key, JSON.stringify({
      severity: 'warning', title, text: 'kind: vnpt_backlog\nendpoint: /api/v1/publish', tenant: 't-1',
    }), defer, at);
    const first = await post('19 invoices pending at VNPT', T0);
    const second = await post('VNPT backlog: 23 invoices still waiting', T0 + 60_000);
    expect(first.created).toBe(true);
    expect(second).toMatchObject({ created: false, request: first.request });
    expect(await requests(env)).toHaveLength(1);
    const [row] = await active(env);
    expect(await active(env)).toHaveLength(1);
    expect(row).toMatchObject({ request_id: idOf(first.request), count: 2, merge_key: 'k:vnpt_backlog|/api/v#/publish|t-1' });
    // The second wording is kept as a pointer, not a second active row.
    expect(await rows(env)).toHaveLength(2);
    expect((await rows(env)).find((r) => r.merged_into)).toMatchObject({ merged_into: row!.fingerprint, closed_reason: 'merged', count: 0 });
    expect(await measureMetric(env, 'active_alerts_7d', P, T0 + HOUR)).toBe(1);
    // Repeats under the second wording keep counting on the same row.
    await post('VNPT backlog: 31 invoices still waiting', T0 + 2 * 60_000);
    expect((await active(env))[0]).toMatchObject({ count: 3 });
  });

  it('A: lands id, time and accent variants of one title on one row', async () => {
    const env = testEnv();
    const first = await fileAlert(env, defer, P, json('Đồng bộ lỗi: job 3f2a9c1e-77aa-4b1c-9d2e-0a1b2c3d4e5f lúc 03:00', 'module: sync'), T0);
    const second = await fileAlert(env, defer, P, json('dong bo LOI — job 7b1d22aa-0000-4b1c-9d2e-ffffeeee1111 luc 04:05!', 'module: sync'), T0 + HOUR);
    expect(second).toMatchObject({ created: false, request: first.request });
    expect(await active(env)).toHaveLength(1);
    expect((await active(env))[0]!.count).toBe(2);
  });

  it('keeps different causes of one kind apart when the alert names no object, and folds their id variants', async () => {
    const env = testEnv();
    const a = await fileAlert(env, defer, P, json('Exception 3f2a9c1e (late_issue) waiting for approval', 'kind: exception_pending'), T0);
    const b = await fileAlert(env, defer, P, json('Exception 7b1d22aa (cancel) waiting for approval', 'kind: exception_pending'), T0 + 1000);
    expect(b).toMatchObject({ created: true });
    expect(b.request).not.toBe(a.request);
    const c = await fileAlert(env, defer, P, json('Exception 0a1b2c3d (late_issue) waiting for approval', 'kind: exception_pending'), T0 + 2000);
    expect(c).toMatchObject({ created: false, request: a.request });
    expect(mergeKeyOf(json('Exception 0a1b2c3d (late_issue) waiting', 'kind: exception_pending'))).toBe('k:exception_pending|title:exception # lateissue waiting|t-1'); // parseAlert strips markdown marks (_) from the title
  });

  it('keeps the fingerprint as key when the title has no Latin letter left', async () => {
    const env = testEnv();
    const fire = json('🔥 1', 'module: x');
    expect(mergeKeyOf(fire)).toBe(fingerprintOf(fire));
    expect(mergeKeyOf(json('故障 42', 'kind: crash'))).toBe(fingerprintOf(json('故障 42', 'kind: crash')));
    expect(mergeKeyOfFingerprint('🔥 #|t-1')).toBe('🔥 #|t-1');
    await fileAlert(env, defer, P, fire, T0);
    const other = await fileAlert(env, defer, P, json('🔥🔥 2', 'module: x'), T0 + 1000);
    expect(other.created).toBe(true);
    expect(await active(env)).toHaveLength(2);
  });

  it('B: keeps alerts of different tenants or different kinds apart', async () => {
    const env = testEnv();
    const t1 = await fileAlert(env, defer, P, json('Queue stalled at provider', 'kind: queue_stalled\nendpoint: /api/publish', 't-1'), T0);
    const t2 = await fileAlert(env, defer, P, json('Queue stalled at provider', 'kind: queue_stalled\nendpoint: /api/publish', 't-2'), T0 + 1000);
    const other = await fileAlert(env, defer, P, json('Outbox stalled at provider', 'kind: outbox_stalled\nendpoint: /api/publish', 't-1'), T0 + 2000);
    const untagged = await fileAlert(env, defer, P, json('Queue stalled at provider', 'kind: queue_stalled\nendpoint: /api/publish', ''), T0 + 3000);
    expect([t1, t2, other, untagged].every((o) => o.created)).toBe(true);
    expect(new Set([t1, t2, other, untagged].map((o) => o.request)).size).toBe(4);
    expect(await active(env)).toHaveLength(4);
    // Another object of the same kind and tenant is another row too.
    const route = await fileAlert(env, defer, P, json('Queue stalled at provider!', 'kind: queue_stalled\nendpoint: /api/cancel', 't-1'), T0 + 4000);
    expect(route.created).toBe(true);
  });

  it('folds a same_as link of the signal judge onto the incident row instead of a second active row', async () => {
    const env = testEnv();
    const legacy = await fileAlert(env, defer, P, { severity: 'warning', title: 'Không có sao lưu', text: 'x', tenant: '' }, T0);
    const id = idOf(legacy.request);
    const linked = await fileAlert(env, defer, P, { severity: 'warning', title: 'Sao lưu vắng mặt', text: 'x', tenant: '', signal: 'system_health/no_backup', sameAs: id }, T0 + HOUR);
    expect(linked).toMatchObject({ created: false, request: legacy.request });
    expect(await active(env)).toHaveLength(1);
    expect((await active(env))[0]).toMatchObject({ request_id: id, count: 2 });
    // The judge still sees the signal key on that incident, so it keeps using it.
    expect(await openIncidents(env, [P])).toEqual([expect.objectContaining({ requestId: id, signal: 'system_health/no_backup' })]);
  });
});

describe('closing quiet alerts (C, D, E, F)', () => {
  const OPEN_WINDOW = QUIET_HOURS_DEFAULT * OPEN_FACTOR_DEFAULT;

  it('C: closes a quiet row whose request is closed or missing, keeps open and recurring ones, runs once per slot', async () => {
    const env = testEnv();
    const settled = await fileAlert(env, defer, P, json('Backup missing', 'module: backup'), T0);
    await act(ctxOf(env, OWNER), idOf(settled.request), 'cancel', { note: 'Đã xử lý.' });
    const held = await fileAlert(env, defer, P, json('Agent offline', 'module: agent'), T0);
    const fresh = await fileAlert(env, defer, P, json('Disk almost full', 'module: disk'), T0);
    await fileAlert(env, defer, P, json('Disk almost full', 'module: disk'), T0 + 60 * HOUR);
    raw(env).exec(`INSERT INTO alert_incidents (project_id, fingerprint, request_id, count, first_at, last_at, last_comment_at, merge_key)
      VALUES ('pad-order', 'stale claim|', 0, 1, '${new Date(T0).toISOString()}', '${new Date(T0).toISOString()}', '${new Date(T0).toISOString()}', 't:stale claim||')`);
    const at = T0 + (QUIET_HOURS_DEFAULT + 1) * HOUR;
    expect(await runAlertMaintenance(env, at)).toMatchObject({ ran: true, closed: 2 });
    expect(await runAlertMaintenance(env, at + 60_000)).toMatchObject({ ran: false });
    const all = await rows(env);
    expect(all.find((r) => r.request_id === idOf(settled.request))).toMatchObject({ closed_reason: 'resolved', closed_at: new Date(at).toISOString() });
    expect(all.find((r) => r.fingerprint === 'stale claim|')).toMatchObject({ closed_reason: 'quiet' });
    // Its request is still open: a fault reported once and not yet settled does not drop out after the quiet window.
    expect(all.find((r) => r.request_id === idOf(held.request))).toMatchObject({ closed_at: '' });
    expect(all.find((r) => r.request_id === idOf(fresh.request))).toMatchObject({ closed_at: '', closed_reason: '' });
  });

  it('C: closes a row whose request stays open only after the open window (quiet window x factor)', async () => {
    const env = testEnv();
    expect(OPEN_FACTOR_DEFAULT).toBe(4);
    const held = await fileAlert(env, defer, P, json('Agent offline', 'module: agent'), T0);
    await runAlertMaintenance(env, T0 + (OPEN_WINDOW - 1) * HOUR);
    expect((await rows(env))[0]).toMatchObject({ closed_at: '' });
    await runAlertMaintenance(env, T0 + (OPEN_WINDOW + 1) * HOUR);
    expect((await rows(env))[0]).toMatchObject({ request_id: idOf(held.request), closed_reason: 'quiet' });
  });

  it('D: leaves closed rows out of the goal metric, keeps open incidents in the judge list, never deletes them', async () => {
    const env = testEnv();
    const settled = await fileAlert(env, defer, P, json('Backup missing', 'module: backup'), T0);
    await act(ctxOf(env, OWNER), idOf(settled.request), 'cancel', { note: 'Đã xử lý.' });
    const held = await fileAlert(env, defer, P, json('Agent offline', 'module: agent'), T0);
    const fresh = await fileAlert(env, defer, P, json('Disk almost full', 'module: disk'), T0 + 70 * HOUR);
    const at = T0 + (QUIET_HOURS_DEFAULT + 1) * HOUR;
    expect(await measureMetric(env, 'active_alerts_7d', P, at)).toBe(3);
    await runAlertMaintenance(env, at);
    expect(await measureMetric(env, 'active_alerts_7d', P, at)).toBe(2);
    const late = T0 + (OPEN_WINDOW + 1) * HOUR;
    await runAlertMaintenance(env, late);
    expect((await rows(env)).find((r) => r.request_id === idOf(held.request))).toMatchObject({ closed_reason: 'quiet' });
    // The signal judge still sees the open incident whose row closed, so the same problem keeps its key.
    expect((await openIncidents(env, [P])).map((i) => i.requestId).sort()).toEqual([idOf(held.request), idOf(fresh.request)].sort());
    expect(await rows(env)).toHaveLength(3);
    expect((await requests(env)).find((r) => r.id === idOf(held.request))).toMatchObject({ status: 'approved' });
  });

  it('E: a recurrence after the close reopens the row on its still-open incident', async () => {
    const env = testEnv();
    const first = await fileAlert(env, defer, P, json('Backup missing', 'module: backup'), T0);
    const at = T0 + (OPEN_WINDOW + 1) * HOUR;
    await runAlertMaintenance(env, at);
    expect((await rows(env))[0]).toMatchObject({ closed_reason: 'quiet' });
    const again = await fileAlert(env, defer, P, json('Backup missing', 'module: backup'), at + HOUR);
    expect(again).toMatchObject({ created: false, request: first.request });
    expect((await rows(env))[0]).toMatchObject({ closed_at: '', closed_reason: '', count: 2 });
    expect(await measureMetric(env, 'active_alerts_7d', P, at + HOUR)).toBe(1);
  });

  it('E: a recurrence after the close of a settled incident opens a new request naming the old one, on the same row', async () => {
    const env = testEnv();
    const first = await fileAlert(env, defer, P, json('Backup missing', 'module: backup'), T0);
    await act(ctxOf(env, OWNER), idOf(first.request), 'cancel', { note: 'Đã xử lý.' });
    const at = T0 + (QUIET_HOURS_DEFAULT + 1) * HOUR;
    await runAlertMaintenance(env, at);
    // A reworded variant follows the merge key onto the same (closed) row.
    const again = await fileAlert(env, defer, P, json('backup MISSING!', 'module: backup'), at + HOUR);
    expect(again.created).toBe(true);
    expect(again.request).not.toBe(first.request);
    const [row] = await active(env);
    expect(await active(env)).toHaveLength(1);
    expect(row).toMatchObject({ request_id: idOf(again.request), count: 1, closed_at: '' });
    expect((await requests(env)).at(-1)!.description).toContain(first.request!);
  });

  it('F: reads the window and the open factor from settings, per project first, clamped', async () => {
    const env = testEnv();
    expect(QUIET_HOURS_DEFAULT).toBe(72);
    expect(await quietWindows(env)).toEqual({ hours: 72, projects: {}, openFactor: 4 });
    const at = new Date(T0).toISOString();
    await setSetting(env, QUIET_HOURS_KEY, '24', at);
    await setSetting(env, `${QUIET_HOURS_KEY}:site-backup`, '200', at);
    await setSetting(env, `${QUIET_HOURS_KEY}:other`, 'soon', at);
    await setSetting(env, OPEN_FACTOR_KEY, '1', at);
    expect(await quietWindows(env)).toEqual({ hours: 24, projects: { 'site-backup': 200 }, openFactor: 1 });
    await fileAlert(env, defer, P, json('Backup missing', 'module: backup'), T0);
    await fileAlert(env, defer, 'site-backup', json('Backup missing', 'module: backup'), T0);
    await runAlertMaintenance(env, T0 + 30 * HOUR);
    expect((await rows(env, P))[0]!.closed_reason).toBe('quiet');
    expect((await rows(env, 'site-backup'))[0]!.closed_at).toBe('');
    await setSetting(env, QUIET_HOURS_KEY, '1', at);
    await setSetting(env, OPEN_FACTOR_KEY, '50', at);
    expect(await quietWindows(env)).toMatchObject({ hours: QUIET_HOURS_MIN, openFactor: OPEN_FACTOR_MAX });
  });
});

describe('rows filed before RT-0728', () => {
  it('gets merge keys and folds id variants, never two open requests and never rows that only share a request', async () => {
    const env = testEnv();
    const seed = (id: number, status: string) => raw(env).exec(`INSERT INTO requests (id, project_id, type, title, priority, description, status,
      requester_email, requester_name, created_at, updated_at) VALUES (${id}, 'pad-order', 'bug', 'Sự cố ${id}', 'high', 'Mô tả đủ dài cho yêu cầu',
      '${status}', 'an@acme.example', 'An', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`);
    seed(101, 'in_progress'); seed(102, 'approved'); seed(103, 'cancelled'); seed(104, 'in_progress');
    const legacy = (fp: string, request: number, last: string) =>
      `('pad-order', '${fp}', ${request}, 1, '2026-11-19T00:00:00.000Z', '2026-11-20T${last}:00.000Z', '2026-11-20T${last}:00.000Z')`;
    raw(env).exec(`INSERT INTO alert_incidents (project_id, fingerprint, request_id, count, first_at, last_at, last_comment_at) VALUES
      ${legacy('exception #f#a#c#e-#aa-#b#c-#d#e-#a#b#c#d#e#f waiting|t-1', 101, '01:00')},
      ${legacy('exception #b#d#aa-#-#b#c-#d#e-ffffeeee# waiting|t-1', 102, '02:00')},
      ${legacy('exception #d#e#f#a#b#c#d#e waiting|t-1', 103, '03:00')},
      ${legacy('exception #b#d#aa-#-#b#c-#d#e-ffffeeee# waiting|t-2', 0, '02:00')},
      ${legacy('không có sao lưu|', 104, '01:00')},
      ${legacy('signal:system_health/no_backup', 104, '02:30')}`);
    expect(await measureMetric(env, 'active_alerts_7d', P, T0)).toBe(6);
    expect(await runAlertMaintenance(env, T0)).toMatchObject({ ran: true, keyed: 6, merged: 1, closed: 0 });
    expect(await measureMetric(env, 'active_alerts_7d', P, T0)).toBe(5);
    const all = await rows(env);
    expect(all).toHaveLength(6);
    const t1 = 'exception #b#d#aa-#-#b#c-#d#e-ffffeeee# waiting|t-1';
    // The settled request's row folds onto the open one (newest open first), not onto the newest row.
    expect(all.find((r) => r.request_id === 103)).toMatchObject({ merged_into: t1, closed_reason: 'merged' });
    // Two open requests of one cause stay two rows until a person settles one.
    expect(all.find((r) => r.request_id === 101)).toMatchObject({ closed_at: '', merged_into: '' });
    expect(all.find((r) => r.fingerprint.endsWith('|t-2'))).toMatchObject({ closed_at: '' });
    // A shared request alone is no reason to fold: the keys differ.
    expect(all.filter((r) => r.request_id === 104).every((r) => r.closed_at === '')).toBe(true);
    // A later alert under a folded fingerprint counts on the row it was folded into.
    const late = await fileAlert(env, defer, P, json('Exception 4D5E6F1A2B3C4D5E waiting', ''), T0 + 1000);
    expect(late).toMatchObject({ created: false, request: 'RT-0102' });
    expect((await rows(env)).find((r) => r.fingerprint === t1)!.count).toBe(2);
  });

  it('keeps the history of a known row when reopening it fails', async () => {
    const env = testEnv();
    const first = await fileAlert(env, defer, P, json('Backup missing', 'module: backup'), T0);
    await act(ctxOf(env, OWNER), idOf(first.request), 'cancel', { note: 'Đã xử lý.' });
    raw(env).exec("CREATE TRIGGER no_requests BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT, 'boom'); END");
    await expect(fileAlert(env, defer, P, json('Backup missing', 'module: backup'), T0 + HOUR)).rejects.toThrow();
    expect(await rows(env)).toEqual([expect.objectContaining({ request_id: idOf(first.request), count: 2 })]);
    raw(env).exec('DROP TRIGGER no_requests');
    expect(await fileAlert(env, defer, P, json('Backup missing', 'module: backup'), T0 + 2 * HOUR)).toMatchObject({ created: true });
  });

  it('runs on the 30-minute slot with a window that always spans two signal judgements', () => {
    expect(MAINTENANCE_SLOT_MS).toBe(30 * 60_000);
    expect(QUIET_HOURS_MIN * HOUR).toBeGreaterThanOrEqual(2 * REJUDGE_MS);
  });
});
