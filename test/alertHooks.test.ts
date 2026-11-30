import { describe, expect, it } from 'vitest';
import { AppError } from '../src/env';
import { DAILY_INCIDENTS, fingerprintOf, parseAlert, receiveAlert, setAlertHook } from '../src/services/alertHooks';
import { act } from '../src/services/workflow';
import { AGENT, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const T0 = Date.parse('2026-11-20T03:00:00Z');
const defer = (work: Promise<unknown>) => { void work.catch(() => undefined); };

const body = (severity: string, title: string, extra = '') =>
  JSON.stringify({ content: `**[${severity}] ${title}**\nChi tiết lỗi${extra}\ntenant: t-1` });

async function setup() {
  const env = testEnv();
  const { url } = await setAlertHook(ctxOf(env, AGENT), 'pad-order', T0);
  const key = url.split('/').pop()!;
  return { env, key, url };
}

const rows = async (env: ReturnType<typeof testEnv>) =>
  (await env.DB.prepare("SELECT id, status, severity, priority, title, description FROM requests ORDER BY id").all<Record<string, unknown>>()).results;

describe('parseAlert', () => {
  it('reads the severity tag, title and tenant', () => {
    expect(parseAlert('**[CRITICAL] Invoice stuck**\nx\ntenant: abc')).toMatchObject({ severity: 'critical', title: 'Invoice stuck', tenant: 'abc' });
    expect(parseAlert('🔴 [ERROR] DB down')).toMatchObject({ severity: 'critical', title: 'DB down' });
    expect(parseAlert('[INFO] Deployed')).toMatchObject({ severity: 'info' });
    expect(parseAlert('Something odd happened')).toMatchObject({ severity: 'warning', title: 'Something odd happened' });
  });

  it('gives repeats with other counts the same fingerprint', () => {
    const a = parseAlert('[WARNING] 19 invoices pending\ntenant: t');
    const b = parseAlert('[WARNING] 23 invoices pending\ntenant: t');
    const c = parseAlert('[WARNING] 23 invoices pending\ntenant: u');
    expect(fingerprintOf(a)).toBe(fingerprintOf(b));
    expect(fingerprintOf(a)).not.toBe(fingerprintOf(c));
  });
});

describe('setAlertHook', () => {
  it('refuses partners and unknown projects', async () => {
    const env = testEnv();
    await expect(setAlertHook(ctxOf(env, PARTNER), 'pad-order')).rejects.toMatchObject({ status: 403 });
    await expect(setAlertHook(ctxOf(env, OWNER), 'nope')).rejects.toMatchObject({ status: 400 });
  });

  it('rotates the key and keeps no forward', async () => {
    const { env, key } = await setup();
    await setAlertHook(ctxOf(env, OWNER), 'pad-order', T0);
    await expect(receiveAlert(env, 'pad-order', key, body('WARNING', 'x happened'), defer, T0)).rejects.toMatchObject({ status: 404 });
    const hook = await env.DB.prepare('SELECT forward_cipher FROM alert_hooks').first<{ forward_cipher: string }>();
    expect(hook!.forward_cipher).toBe('');
  });
});

describe('receiveAlert', () => {
  it('opens an urgent incident for a critical alert', async () => {
    const { env, key } = await setup();
    const raw = body('CRITICAL', 'Invoice stuck at provider');
    const out = await receiveAlert(env, 'pad-order', key, raw, defer, T0);
    expect(out).toMatchObject({ created: true });
    const [request] = await rows(env);
    expect(request).toMatchObject({ status: 'approved', severity: 'critical', priority: 'urgent' });
    expect(String(request!.title)).toContain('Invoice stuck at provider');
    expect(String(request!.description)).toContain('Chi tiết lỗi');
  });

  it('counts repeats on the open incident, comments at most hourly, and reopens after it closes', async () => {
    const { env, key } = await setup();
    const first = await receiveAlert(env, 'pad-order', key, body('WARNING', '19 invoices pending'), defer, T0);
    await receiveAlert(env, 'pad-order', key, body('WARNING', '20 invoices pending'), defer, T0 + 60_000);
    const late = await receiveAlert(env, 'pad-order', key, body('WARNING', '21 invoices pending'), defer, T0 + 2 * 3600_000);
    expect(late).toMatchObject({ request: first.request, created: false });
    expect(await rows(env)).toHaveLength(1);
    const comments = await env.DB.prepare('SELECT body FROM comments').all<{ body: string }>();
    expect(comments.results.filter((c) => c.body.includes('lần thứ 3'))).toHaveLength(1);
    expect(comments.results.filter((c) => c.body.includes('lần thứ 2'))).toHaveLength(0);

    const id = (await rows(env))[0]!.id as number;
    await act(ctxOf(env, OWNER), id, 'cancel', { note: 'Đã xử lý ở yêu cầu khác.' });
    const reopened = await receiveAlert(env, 'pad-order', key, body('WARNING', '5 invoices pending'), defer, T0 + 3 * 3600_000);
    expect(reopened.created).toBe(true);
    const all = await rows(env);
    expect(all).toHaveLength(2);
    expect(String(all[1]!.description)).toContain(first.request!);
  });

  it('only logs info alerts and caps new incidents per day', async () => {
    const { env, key } = await setup();
    expect(await receiveAlert(env, 'pad-order', key, body('INFO', 'deployed'), defer, T0)).toMatchObject({ request: null });
    for (let i = 0; i < DAILY_INCIDENTS; i++) await receiveAlert(env, 'pad-order', key, body('WARNING', `problem ${'x'.repeat(i + 1)}`), defer, T0);
    const capped = await receiveAlert(env, 'pad-order', key, body('WARNING', 'one more problem'), defer, T0);
    expect(capped).toMatchObject({ request: null });
    expect(await rows(env)).toHaveLength(DAILY_INCIDENTS);
  });

  it('accepts a plain JSON signal', async () => {
    const { env, key } = await setup();
    const raw = JSON.stringify({ severity: 'critical', title: 'Queue stalled', text: 'outbox 40 rows', tenant: 't-9' });
    expect(await receiveAlert(env, 'pad-order', key, raw, defer, T0)).toMatchObject({ created: true });
    const [request] = await rows(env);
    expect(request).toMatchObject({ severity: 'critical', priority: 'urgent' });
    expect(String(request!.title)).toContain('Queue stalled');
    expect(String(request!.description)).toContain('outbox 40 rows');
  });

  it('rejects unknown keys and bodies that are not webhook JSON', async () => {
    const { env, key } = await setup();
    await expect(receiveAlert(env, 'pad-order', 'wrong', body('WARNING', 'x'), defer, T0)).rejects.toBeInstanceOf(AppError);
    await expect(receiveAlert(env, 'site-backup', key, body('WARNING', 'x'), defer, T0)).rejects.toMatchObject({ status: 404 });
    await expect(receiveAlert(env, 'pad-order', key, 'not json', defer, T0)).rejects.toMatchObject({ status: 400 });
    await expect(receiveAlert(env, 'pad-order', key, '{}', defer, T0)).rejects.toMatchObject({ status: 400 });
  });
});
