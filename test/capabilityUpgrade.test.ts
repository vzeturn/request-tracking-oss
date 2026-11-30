import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { requestUpgrade, setUpgradePolicy, parsePolicy } from '../src/services/capabilityUpgrade';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret' } as never);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO projects (id, name, org, description, repo_path, active, created_at) VALUES ('request-tracking', 'Request Tracking', 'sr', 'hub', '', 1, '2026-01-01T00:00:00Z')",
  ).run();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc đối tác chờ năng lực hub' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  await env.DB.prepare("UPDATE requests SET status = 'in_progress', claimed_by = 'cloud' WHERE id = ?").bind(made.id).run();
  return { env, id: made.id };
}

const ask = { target: 'hub', missing: ['công cụ MCP đọc log Worker'], why: 'Không đọc được log để chẩn đoán RT' };

describe('hub AI files and approves its own capability upgrades (ADR 0122, RT-1041)', () => {
  it('files an approved urgent unblocker on request-tracking and parks the stuck request on it', async () => {
    const { env, id } = await setup();
    const result = await requestUpgrade(ctxOf(env, AGENT), id, ask);
    expect(result).toMatchObject({ created: true, approved: true, parked: true, reason: '' });
    const upgrade = await getRequest(ctxOf(env, OWNER), Number(result.upgrade.slice(3)));
    expect(upgrade).toMatchObject({ status: 'approved', project_id: 'request-tracking', decided_by: 'AI hub (nâng cấp năng lực)', unblocker: true });
    expect(['urgent', 'high']).toContain(upgrade.priority);
    const stuck = await getRequest(ctxOf(env, OWNER), id);
    expect(stuck).toMatchObject({ waiting_on: 'hub', claimed_by: '' });
    expect(JSON.stringify(stuck.waiting_blocked_by)).toContain(result.upgrade);

    // Asking again reuses the open upgrade.
    const again = await requestUpgrade(ctxOf(env, AGENT), id, ask);
    expect(again).toMatchObject({ upgrade: result.upgrade, created: false, approved: true });
  });

  it('files a project upgrade on the named project, without a stuck request', async () => {
    const { env } = await setup();
    const result = await requestUpgrade(ctxOf(env, AGENT), null, { target: 'project', project_id: 'pad-order', missing: ['API xem outbox'], why: 'thiếu kênh' });
    expect(result).toMatchObject({ created: true, approved: true, parked: false });
    expect((await getRequest(ctxOf(env, OWNER), Number(result.upgrade.slice(3)))).project_id).toBe('pad-order');
  });

  it('holds an upgrade that touches money for the owner', async () => {
    const { env, id } = await setup();
    const result = await requestUpgrade(ctxOf(env, AGENT), id, { target: 'cloud', missing: ['mua gói Fly cao hơn'], why: 'purchase paid plan' });
    expect(result.approved).toBe(false);
    expect(result.reason).not.toBe('');
    const upgrade = await getRequest(ctxOf(env, OWNER), Number(result.upgrade.slice(3)));
    expect(upgrade.status).toBe('submitted');
    const held = await env.DB.prepare('SELECT owner_hold FROM requests WHERE id = ?').bind(upgrade.id).first<number>('owner_hold');
    expect(held).toBe(1);
  });

  it('stops self-approving past the daily cap and when switched off', async () => {
    const { env } = await setup();
    await setUpgradePolicy(ctxOf(env, OWNER), { daily_cap: 1 });
    expect((await requestUpgrade(ctxOf(env, AGENT), null, { ...ask, missing: ['đồng bộ lịch sử thanh toán sang kho dữ liệu phân tích hằng đêm'] })).approved).toBe(true);
    expect((await requestUpgrade(ctxOf(env, AGENT), null, { ...ask, missing: ['webhook Discord báo sự cố máy in bếp'] })).approved).toBe(false);
    await setUpgradePolicy(ctxOf(env, OWNER), { daily_cap: null, enabled: false });
    const off = await requestUpgrade(ctxOf(env, AGENT), null, { ...ask, missing: ['kiểm tra chứng chỉ TLS hết hạn của mọi tên miền khách'] });
    expect(off).toMatchObject({ approved: false });
    expect(off.reason).toContain('đang tắt');
  });

  it('refuses partners and bad input; parses the policy with defaults', async () => {
    const { env, id } = await setup();
    await expect(requestUpgrade(ctxOf(env, PARTNER), id, ask)).rejects.toThrow();
    await expect(requestUpgrade(ctxOf(env, AGENT), id, { ...ask, target: 'moon' })).rejects.toThrow();
    await expect(setUpgradePolicy(ctxOf(env, PARTNER), {})).rejects.toThrow();
    expect(parsePolicy('')).toEqual({ enabled: true, daily_cap: 20 });
    expect(parsePolicy('{"daily_cap": 999}')).toEqual({ enabled: true, daily_cap: 20 });
  });
});
