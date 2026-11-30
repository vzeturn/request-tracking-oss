import { describe, expect, it } from 'vitest';
import { createRequest, getRequest, setRequiresImac } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { candidates, cloudFirst, dispatchNext } from '../src/services/cloudDispatch';
import { claimWork } from '../src/services/fleet';
import { requestImacAccess } from '../src/services/imacAccess';
import { openKit, setCloudKit } from '../src/services/cloudPass';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const none = () => undefined;

async function setup() {
  const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
  await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
  const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc của đối tác cần quyền' });
  await act(ctxOf(env, OWNER), made.id, 'approve');
  return { env, id: made.id };
}

describe('a hard request is not held for the cloud when no cloud session works it', () => {
  it('releases a high-priority request to a machine but keeps a normal one cloud-first', async () => {
    const { env, id } = await setup();
    await env.DB.prepare("UPDATE requests SET priority = 'normal' WHERE id = ?").bind(id).run();
    expect(await cloudFirst(env, id)).toContain('cloud làm trước');
    await env.DB.prepare("UPDATE requests SET priority = 'high' WHERE id = ?").bind(id).run();
    expect(await cloudFirst(env, id)).toBe('');
  });
});

describe('missing permission goes to the iMac and the stuck request resumes by itself (RT-0427)', () => {
  it('keeps a request marked "bắt buộc iMac xử lý" off the cloud and off other machines', async () => {
    const { env, id } = await setup();
    expect((await candidates(env, Date.now())).map((c) => c.id)).toContain(id);
    const marked = await setRequiresImac(ctxOf(env, OWNER), id, { requires_imac: true });
    expect(marked.requires_imac).toBe(true);
    expect((await candidates(env, Date.now())).map((c) => c.id)).not.toContain(id);
    expect(await cloudFirst(env, id)).toBe('');
    expect(await claimWork(env, { machine: 'mac-mini', id })).toMatchObject({ claimed: false, reason: 'bắt buộc iMac xử lý (RT-0427)' });
    expect(await claimWork(env, { machine: 'imac', id })).toMatchObject({ claimed: true });
    await expect(setRequiresImac(ctxOf(env, PARTNER), id, { requires_imac: false })).rejects.toThrow();
  });

  it('files an approved permission request any machine or cloud session may take, parks the stuck one, resumes it on delivery (RT-0451)', async () => {
    const { env, id } = await setup();
    const started = await dispatchNext(env, none);
    expect(started).toMatchObject({ state: 'work' });
    await act(ctxOf(env, AGENT), id, 'start', {} as never).catch(() => undefined);
    await env.DB.prepare("UPDATE requests SET status = 'in_progress' WHERE id = ?").bind(id).run();

    const result = await requestImacAccess(ctxOf(env, AGENT), id, { missing: ['quyền ghi repo LGC-PadOrder'], why: 'git push trả 403' });
    expect(result).toMatchObject({ created: true, parked: true });
    const grantId = Number(result.grant.slice(3));
    const grant = await getRequest(ctxOf(env, OWNER), grantId);
    expect(grant).toMatchObject({ status: 'approved', requires_imac: false, project_id: 'pad-order' });
    const stuck = await getRequest(ctxOf(env, OWNER), id);
    expect(stuck).toMatchObject({ waiting_on: 'hub', claimed_by: '' });
    expect(stuck.waiting_note).toContain(result.grant);
    // The cloud may take the grant (full authority, RT-0451); the stuck one waits.
    expect((await candidates(env, Date.now())).map((c) => c.id)).toContain(grantId);
    expect((await candidates(env, Date.now())).map((c) => c.id)).not.toContain(id);

    // Asking again for the same permission reuses the open request.
    const again = await requestImacAccess(ctxOf(env, AGENT), id, { missing: ['quyền ghi repo LGC-PadOrder'], why: 'vẫn 403' });
    expect(again).toMatchObject({ grant: result.grant, created: false });

    await act(ctxOf(env, AGENT), grantId, 'start', {} as never);
    await act(ctxOf(env, AGENT), grantId, 'deliver', {
      solution: 'Đã cấp quyền ghi repo.', result: 'Phiên cloud push được.', verification: 'Nơi kiểm tra: gh api repos/example-org/acme-pad-order, permissions.push = true.' + '\n1. Trợ lý AI có đủ quyền: gh api thấy push = true.\n2. RT-0001 tự chạy lại và làm tiếp được: đạt.',
    } as never);
    const back = await getRequest(ctxOf(env, OWNER), id);
    expect(back.waiting_on).toBe('scheduled');
    expect((await candidates(env, Date.now() + 1000)).map((c) => c.id)).toContain(id);
  });

  it('never nests a grant inside a grant: the stuck grant goes to the iMac instead (RT-0946)', async () => {
    const { env, id } = await setup();
    await env.DB.prepare("UPDATE requests SET status = 'in_progress' WHERE id = ?").bind(id).run();
    const first = await requestImacAccess(ctxOf(env, AGENT), id, { missing: ['set_account_config'], why: 'FORBIDDEN' });
    const grantId = Number(first.grant.slice(3));
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', claimed_by = 'cloud' WHERE id = ?").bind(grantId).run();
    const nested = await requestImacAccess(ctxOf(env, AGENT), grantId, { missing: ['quyền tự cấp set_account_config'], why: 'cloud không tự cấp' });
    expect(nested).toMatchObject({ grant: first.grant, created: false, parked: true });
    const grant = await getRequest(ctxOf(env, OWNER), grantId);
    expect(grant).toMatchObject({ requires_imac: true, waiting_on: '', claimed_by: '' });
    const grants = await env.DB.prepare("SELECT COUNT(*) AS n FROM requests WHERE origin = 'ai_grant'").first<{ n: number }>();
    expect(grants?.n).toBe(1);
    expect((await candidates(env, Date.now())).map((c) => c.id)).not.toContain(grantId);
  });

  it('keeps a grant that needs the physical iMac off the cloud (RT-0451)', async () => {
    const { env, id } = await setup();
    await env.DB.prepare("UPDATE requests SET status = 'in_progress' WHERE id = ?").bind(id).run();
    const result = await requestImacAccess(ctxOf(env, AGENT), id, { missing: ['ký ứng dụng bằng Xcode'], why: 'cần macOS', physical: true });
    const grantId = Number(result.grant.slice(3));
    expect(await getRequest(ctxOf(env, OWNER), grantId)).toMatchObject({ status: 'approved', requires_imac: true });
    expect((await candidates(env, Date.now())).map((c) => c.id)).not.toContain(grantId);
  });

  it('answers the same ask from a sibling project of the org with the org grant, never a second request (RT-0704)', async () => {
    const { env, id } = await setup();
    await env.DB.prepare("UPDATE requests SET status = 'in_progress' WHERE id = ?").bind(id).run();
    const first = await requestImacAccess(ctxOf(env, AGENT), id, { missing: ['quyền org GitHub'], why: 'push 403' });
    await env.DB.prepare("INSERT INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES ('sea-pms', 'Acme PMS', 'acme', '', '~/x', 1, 2, '2026-11-01T00:00:00.000Z')").run();
    const sibling = await createRequest(ctxOf(env, OWNER), { ...FEATURE, project_id: 'sea-pms', title: 'Việc khác cùng org' } as never);
    await env.DB.prepare("UPDATE requests SET status = 'in_progress' WHERE id = ?").bind(sibling.id).run();
    const open = await requestImacAccess(ctxOf(env, AGENT), sibling.id, { missing: ['quyền org GitHub'], why: 'push 403' });
    expect(open).toMatchObject({ grant: first.grant, created: false });
    const grantId = Number(first.grant.slice(3));
    await env.DB.prepare("UPDATE requests SET status = 'delivered' WHERE id = ?").bind(grantId).run();
    const third = await requestImacAccess(ctxOf(env, AGENT), sibling.id, { missing: ['quyền org GitHub'], why: 'lại 403' });
    expect(third).toMatchObject({ grant: first.grant, created: false, parked: false });
    expect(third.note).toContain('ở cấp tổ chức');
  });

  it('grants a key some kit holds to the asking project and its org siblings by itself, no request filed (RT-0704)', async () => {
    const env = testEnv({ OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(9))) } as never);
    const raw = (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw;
    raw.exec(`INSERT INTO projects (id, name, org, description, repo_path, active, sort, created_at) VALUES
      ('sea-pms', 'Acme PMS', 'acme', '', '~/x', 1, 2, '2026-11-01T00:00:00.000Z'),
      ('acme-bfcheck', 'Acme BF', 'acme', '', '~/y', 1, 3, '2026-11-01T00:00:00.000Z')`);
    await setCloudKit(ctxOf(env, AGENT), 'sea-pms', { SENTRY_AUTH_TOKEN: 'sentry-secret-value' });
    await setCloudKit(ctxOf(env, AGENT), 'acme-bfcheck', { OTHER_KEY: 'other-secret-value' });
    const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Cần Sentry' });
    await act(ctxOf(env, OWNER), made.id, 'approve');
    await env.DB.prepare("UPDATE requests SET status = 'in_progress' WHERE id = ?").bind(made.id).run();
    const result = await requestImacAccess(ctxOf(env, AGENT), made.id, { missing: ['SENTRY_AUTH_TOKEN'], why: 'đẩy sourcemap' });
    expect(result).toMatchObject({ grant: '', parked: false, created: false });
    expect(result.note).toContain('Hub đã tự cấp');
    expect(JSON.stringify(result)).not.toContain('sentry-secret-value');
    expect((await openKit(env, 'pad-order')).SENTRY_AUTH_TOKEN).toBe('sentry-secret-value');
    expect((await openKit(env, 'acme-bfcheck')).SENTRY_AUTH_TOKEN).toBe('sentry-secret-value');
    const events = await env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'org_grant'").bind(made.id).all<{ detail: string }>();
    expect(events.results).toHaveLength(1);
    expect(events.results[0].detail).not.toContain('sentry-secret-value');
    // A Vault credential is never self-granted: it falls through to a grant request.
    const vault = await requestImacAccess(ctxOf(env, AGENT), made.id, { missing: ['VAULT_HUB_ADMIN_SECRET_ID'], why: 'x' });
    expect(vault.grant).toMatch(/^RT-/);
  });
});
