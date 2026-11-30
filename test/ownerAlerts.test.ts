import { describe, expect, it } from 'vitest';
import type { Actor } from '../src/env';
import type { Ctx } from '../src/services/context';
import {
  classify, finishOwnerAlert, markAlertsSeen, openAlertIds, raiseOwnerAlert, settleFinishedAlerts, settleOwnerActions, unseenAlerts,
} from '../src/services/ownerAlerts';
import { noticeFor } from '../src/services/hubCalls';
import { createRequest } from '../src/services/requests';
import { addComment } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, testEnv } from './d1';

function setup() {
  const env = testEnv();
  const pending: Promise<unknown>[] = [];
  const as = (actor: Actor): Ctx => ({ env, actor, defer: (work) => { pending.push(work); } });
  const settle = async () => { await Promise.all(pending.splice(0)); };
  const rows = async () => (await env.DB.prepare('SELECT * FROM owner_alerts ORDER BY id').all<Record<string, unknown>>()).results;
  return { env, as, settle, rows };
}

describe('owner alert playbooks (RT-0866)', () => {
  it('classifies every alert with a tier and a runbook anchor', () => {
    expect(classify('incident_warning').tier).toBe('silent');
    expect(classify('incident_critical')).toMatchObject({ tier: 'high', phase: 'handling' });
    expect(classify('decision').runbook).toContain('OWNER_ALERTS.md#decision');
  });

  it('writes nothing for a silent playbook: what the AI settles alone is not announced', async () => {
    const { env, rows } = setup();
    expect(await raiseOwnerAlert(env, { playbook: 'incident_warning', title: 'x', dedupe: 'incident:1' })).toBeNull();
    expect(await rows()).toHaveLength(0);
  });

  it('raises one open alert per cause and adds the playbook line', async () => {
    const { env, rows } = setup();
    const first = await raiseOwnerAlert(env, { playbook: 'hub_vault', title: 'Vault', detail: 'role x', dedupe: 'hub:vault_rotation' });
    expect(first).toBeGreaterThan(0);
    expect(await raiseOwnerAlert(env, { playbook: 'hub_vault', title: 'Vault', dedupe: 'hub:vault_rotation' })).toBeNull();
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(String(all[0]?.body)).toContain('Mở Vault');
    expect(String(all[0]?.body)).toContain('role x');
  });
});

describe('read-once toasts', () => {
  it('shows a toast once per owner and only to owners', async () => {
    const { env, as } = setup();
    const id = await raiseOwnerAlert(env, { playbook: 'hub_call', title: 'Cần anh', dedupe: 'hub:triage' });
    expect((await unseenAlerts(as(OWNER))).map((a) => a.id)).toEqual([id]);
    expect(await unseenAlerts(as(PARTNER))).toEqual([]);
    expect(await markAlertsSeen(as(PARTNER), [id])).toEqual({ seen: 0 });
    expect(await markAlertsSeen(as(OWNER), [id, 'x', -1])).toEqual({ seen: 1 });
    expect(await unseenAlerts(as(OWNER))).toEqual([]);
  });

  it('a non-call notice finishes the open alert with one done toast; with nothing open it stays silent', async () => {
    const { env, as } = setup();
    const send = noticeFor(env, 'watcher_check');
    await send('Máy imac ngừng điểm danh', true);
    const [raised] = await unseenAlerts(as(OWNER));
    expect(raised).toMatchObject({ playbook: 'hub_watcher', tier: 'high', phase: 'handling' });
    await markAlertsSeen(as(OWNER), [raised!.id]);
    await send('Máy imac đã điểm danh lại', false);
    const after = await unseenAlerts(as(OWNER));
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ phase: 'done', tier: 'info' });
    expect(after[0]?.title).toContain('Đã xong');
    expect(await finishOwnerAlert(env, 'hub:watcher_check', 'again')).toBe(false);
  });
});

describe('settling', () => {
  it('a partner change calls the owner once; the owner acting withdraws the toast', async () => {
    const { as, settle } = setup();
    const made = await createRequest(as(PARTNER), FEATURE);
    await settle();
    await addComment(as(PARTNER), made.id, { body: 'Thêm thông tin' });
    await settle();
    const open = await unseenAlerts(as(OWNER));
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ request_id: made.id, phase: 'action' });
    await addComment(as(OWNER), made.id, { body: 'Đã xem' });
    await settle();
    expect(await unseenAlerts(as(OWNER))).toEqual([]);
  });

  it('an agent change does not call the owner', async () => {
    const { as, settle, rows } = setup();
    const made = await createRequest(as(OWNER), FEATURE);
    await settle();
    await addComment(as(AGENT), made.id, { body: 'Đang làm' });
    await settle();
    expect(await rows()).toHaveLength(0);
  });

  it('a handled incident leaves a done toast when its request finishes', async () => {
    const { env, as, settle } = setup();
    const made = await createRequest(as(OWNER), FEATURE);
    await settle();
    await raiseOwnerAlert(env, { playbook: 'incident_critical', title: 'Sập', requestId: made.id, dedupe: `incident:${made.id}` });
    expect(await settleFinishedAlerts(env)).toBe(0);
    await env.DB.prepare("UPDATE requests SET status = 'delivered' WHERE id = ?").bind(made.id).run();
    expect(await settleFinishedAlerts(env)).toBe(1);
    const shown = await unseenAlerts(as(OWNER));
    expect(shown.map((a) => a.phase)).toEqual(['done']);
    expect(await settleFinishedAlerts(env)).toBe(0);
  });

  it('a notice whose request is finished is hidden at once, before the cron pass (RT-1311)', async () => {
    const { env, as, settle } = setup();
    const made = await createRequest(as(OWNER), FEATURE);
    await settle();
    const id = await raiseOwnerAlert(env, { playbook: 'owner_action', title: 'Chờ anh', requestId: made.id, dedupe: `action:${made.id}` });
    expect((await openAlertIds(as(OWNER)))).toEqual([id]);
    await env.DB.prepare("UPDATE requests SET status = 'accepted' WHERE id = ?").bind(made.id).run();
    expect(await unseenAlerts(as(OWNER))).toEqual([]);
    expect(await openAlertIds(as(OWNER))).toEqual([]);
    expect(await openAlertIds(as(PARTNER))).toEqual([]);
  });

  it('a condition that cleared leaves no open id, and the done note is not an open alert', async () => {
    const { env, as } = setup();
    const id = await raiseOwnerAlert(env, { playbook: 'hub_watcher', title: 'Watcher', dedupe: 'hub:watcher_check' });
    expect(await openAlertIds(as(OWNER))).toEqual([id]);
    await noticeFor(env, 'watcher_check')('back', false);
    expect(await openAlertIds(as(OWNER))).toEqual([]);
  });

  it('settleOwnerActions leaves handling alerts open', async () => {
    const { env, as } = setup();
    await raiseOwnerAlert(env, { playbook: 'incident_critical', title: 'Sập', requestId: 7, dedupe: 'incident:7' });
    await settleOwnerActions(env, 7);
    expect(await unseenAlerts(as(OWNER))).toHaveLength(1);
  });
});
