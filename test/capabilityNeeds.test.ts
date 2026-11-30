import { describe, expect, it } from 'vitest';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { listCapabilityNeeds, requestCapabilities, resolveCapabilityNeed } from '../src/services/capabilityNeeds';
import { pullCloudKit, setCloudKit } from '../src/services/cloudPass';
import { watcherCheckin } from '../src/services/fleet';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

const KEYSTORE = { kind: 'file', name: 'repo/guest-app/android/upload-keystore.jks', why: 'Ký bản Android', hint: 'iMac ~/keys' };
const PRODUCT_KEY = { kind: 'secret', name: 'DLAGENT_PRODUCT_KEY', why: 'Ghi danh agent mới' };

const VAULT = { OPS_VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) } as never;

const started = async (machineOn = true) => {
  const env = testEnv(VAULT);
  if (machineOn) await watcherCheckin(env, { machine: 'imac', name: 'iMac' });
  const agent = ctxOf(env, AGENT);
  const made = await createRequest(agent, FEATURE, { ownerDirect: true });
  await act(agent, made.id, 'start');
  return { env, agent, id: made.id };
};

describe('capability needs', () => {
  it('parks the request on the hub and resumes it when the last need is supplied', async () => {
    const { env, agent, id } = await started();
    const asked = await requestCapabilities(agent, id, [KEYSTORE, PRODUCT_KEY]);
    expect(asked.open.map((n) => n.name)).toEqual([KEYSTORE.name, PRODUCT_KEY.name]);
    await requestCapabilities(agent, id, [PRODUCT_KEY]);
    const open = await listCapabilityNeeds(agent);
    expect(open).toHaveLength(2);
    let request = await getRequest(agent, id);
    expect(request.waiting_on).toBe('hub');
    expect(request.waiting_note).toContain('[chờ cấp năng lực]');

    expect(await resolveCapabilityNeed(agent, open[0]!.id, 'supplied', 'kit bundle')).toMatchObject({ resumed: false });
    expect((await getRequest(agent, id)).waiting_on).toBe('hub');
    expect(await resolveCapabilityNeed(agent, open[1]!.id, 'supplied', 'env')).toMatchObject({ resumed: true });
    request = await getRequest(agent, id);
    expect(request.waiting_on).toBe('');
    expect(request.events.some((e) => e.kind === 'resumed' && e.detail.includes('DLAGENT_PRODUCT_KEY'))).toBe(true);
    expect(await resolveCapabilityNeed(agent, open[1]!.id, 'supplied', 'again')).toMatchObject({ resumed: false });
  });

  it('hands a need no source has back to the AI on the cloud instead of the owner (ADR 0121, RT-1072)', async () => {
    const { agent, id } = await started();
    const asked = await requestCapabilities(agent, id, [PRODUCT_KEY]);
    const before = Date.now();
    const result = await resolveCapabilityNeed(agent, asked.open[0]!.id, 'unavailable', 'không có trên iMac');
    expect(result).toMatchObject({ asked_owner: false, ai_provisions: true, resumed: false });
    const request = await getRequest(agent, id);
    expect(request.waiting_on).toBe('scheduled');
    expect(request.requires_imac).toBeFalsy();
    expect(request.waiting_note).toContain('Không có sẵn nguồn cho DLAGENT_PRODUCT_KEY');
    expect(request.waiting_note).toContain('set_cloud_kit merge');
    const due = Date.parse(request.waiting_until);
    expect(due).toBeGreaterThan(before);
    expect(due).toBeLessThanOrEqual(Date.now() + 2 * 60_000 + 1000);
    expect(request.events.some((e) => e.kind === 'decision' && e.detail.includes('AI tự tạo rồi ghi vào kit'))).toBe(true);
  });

  it('asks the owner only when the same need comes back unavailable a second time (true loop)', async () => {
    const { env, agent, id } = await started();
    const first = await requestCapabilities(agent, id, [PRODUCT_KEY]);
    await resolveCapabilityNeed(agent, first.open[0]!.id, 'unavailable', 'không có trên iMac');
    const second = await requestCapabilities(agent, id, [PRODUCT_KEY]);
    const result = await resolveCapabilityNeed(ctxOf(env, OWNER), second.open[0]!.id, 'unavailable', 'vẫn không có');
    expect(result).toMatchObject({ asked_owner: true, ai_provisions: false });
    const request = await getRequest(agent, id);
    expect(request.waiting_on).toBe('owner');
    expect(request.waiting_options).toContain('Đã cấp, làm tiếp');
    expect(request.waiting_note).toContain('lặp lại');
  });

  it('never stores a key value given in why, hint or note', async () => {
    const { env, agent, id } = await started();
    const leak = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4';
    const pass = 'cp_332_1795167087_' + 'AJZCdaTwirJjsdr0SlsLHGvx';
    const asked = await requestCapabilities(agent, id, [{ kind: 'secret', name: 'GH_DEPLOY', why: `Push bản phát hành ${leak}`, hint: `token=${pass} ở console` }]);
    const need = asked.open[0]!;
    expect(`${need.why} ${need.hint}`).not.toContain(leak);
    expect(need.hint).not.toContain(pass);
    expect(need.hint).toContain('ở console');
    await resolveCapabilityNeed(ctxOf(env, OWNER), need.id, 'unavailable', `thử ${leak}`);
    const request = await getRequest(agent, id);
    expect(JSON.stringify(request)).not.toContain(leak);
    expect(JSON.stringify(request)).not.toContain(pass);
  });

  it('validates names and keeps supply to the owner and the iMac', async () => {
    const { env, agent, id } = await started();
    await expect(requestCapabilities(agent, id, [{ kind: 'secret', name: 'lower_case', why: 'cần khóa' }])).rejects.toThrow(/upper snake/);
    await expect(requestCapabilities(agent, id, [{ kind: 'file', name: '../etc/passwd', why: 'cần tệp' }])).rejects.toThrow(/relative path/);
    await expect(requestCapabilities(agent, id, [{ kind: 'file', name: '/abs/key.jks', why: 'cần tệp' }])).rejects.toThrow(/relative path/);
    await expect(requestCapabilities(agent, id, [{ kind: 'secret', name: 'GOOD_NAME', why: '' }])).rejects.toThrow(/why/);
    await expect(requestCapabilities(agent, id, [])).rejects.toThrow(/items/);
    await expect(listCapabilityNeeds(ctxOf(env, PARTNER))).rejects.toThrow();
  });

  it('copies a key another project kit holds at once, without the iMac (RT-0482)', async () => {
    const { env, agent, id } = await started(false);
    await setCloudKit(agent, 'site-backup', { DLAGENT_PRODUCT_KEY: 'v1', GH_TOKEN: 'g' });
    const asked = await requestCapabilities(agent, id, [PRODUCT_KEY, { kind: 'secret', name: 'GH_TOKEN_SITE_BACKUP', why: 'Đẩy mã sang repo khác' }]);
    expect(asked).toMatchObject({ open: [], waiting_on: '', supplied: { DLAGENT_PRODUCT_KEY: 'site-backup', GH_TOKEN_SITE_BACKUP: 'site-backup' } });
    const kit = await pullCloudKit(ctxOf(env, OWNER), 'pad-order');
    expect(kit.secrets).toMatchObject({ DLAGENT_PRODUCT_KEY: 'v1', GH_TOKEN_SITE_BACKUP: 'g' });
    const request = await getRequest(agent, id);
    expect(request.waiting_on).toBe('');
    expect(request.events.some((e) => e.kind === 'capability_supplied')).toBe(true);
    expect(JSON.stringify(request)).not.toContain('v1');
  });

  it('never asks the owner when no watcher runs: the need waits for the AI to provision it (RT-0781)', async () => {
    const { env, agent, id } = await started(false);
    await watcherCheckin(env, { machine: 'imac', offline: true });
    const asked = await requestCapabilities(agent, id, [KEYSTORE]);
    expect(asked.waiting_on).toBe('hub');
    const request = await getRequest(agent, id);
    expect(request.waiting_on).toBe('hub');
    expect(request.waiting_note).toContain(KEYSTORE.name);
  });
});
