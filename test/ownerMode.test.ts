import { describe, expect, it } from 'vitest';
import { ownerModeActive } from '../src/services/ownerMode';
import { allowedToolNames } from '../src/ai/opsAgent';

describe('owner mode', () => {
  const now = Date.parse('2026-11-22T00:00:00Z');
  it('is on only before the stored instant', () => {
    expect(ownerModeActive('2026-11-29T16:59:00.000Z', now)).toBe(true);
    expect(ownerModeActive('2026-11-21T00:00:00Z', now)).toBe(false);
    expect(ownerModeActive('', now)).toBe(false);
  });
  it('lifts the account tool block but keeps a project blocked tool', () => {
    const policy = { read_tools: [], write_tools: ['library_account_action', 'pay'], blocked_tools: ['pay'] };
    expect([...allowedToolNames(policy)]).toEqual([]);
    expect([...allowedToolNames({ ...policy, owner_mode: true })]).toEqual(['library_account_action']);
  });
});

import { pickOwnerAnswer } from '../src/services/ownerWaits';

describe('owner waits answered by the hub AI', () => {
  const row = (note: string, options: string[], hold = 0) => ({ id: 1, waiting_note: note, waiting_options: JSON.stringify(options), owner_hold: hold });
  it('takes the recommended option, else the first', () => {
    expect(pickOwnerAnswer(row('Chọn hướng', ['Merge thiếu cột', 'Mở rộng API (Recommended)']))).toEqual({ release: true, choice: 'Mở rộng API (Recommended)' });
    expect(pickOwnerAnswer(row('Chọn hướng', ['A', 'B'])).choice).toBe('A');
  });
  it('releases an open question to decide by best practice', () => {
    expect(pickOwnerAnswer(row('Cần quyết định kiến trúc', []))).toEqual({ release: true, choice: '' });
  });
  it('keeps money, legal, customer-data and holds with the owner', () => {
    expect(pickOwnerAnswer(row('Cần nâng gói trả phí', ['Đồng ý', 'Không'])).release).toBe(false);
    expect(pickOwnerAnswer(row('Ký hợp đồng với đối tác', [])).release).toBe(false);
    expect(pickOwnerAnswer(row('ok', ['A'], 1)).release).toBe(false);
  });
  it('never answers "I did it" for the owner (RT-0784)', () => {
    expect(pickOwnerAnswer(row('Cần gỡ dịch vụ', ['Đã gỡ dịch vụ cũ, kiểm tra lại', 'Chưa gỡ'])).release).toBe(false);
    expect(pickOwnerAnswer(row('Chọn', ['Chạy lại lệnh cài', 'Bỏ qua'])).release).toBe(true);
  });
});

import { keyNamesIn, pickAccessAnswer } from '../src/services/ownerWaits';

describe('access waits granted in owner mode (owner 2026-11-24)', () => {
  const row = (note: string, options: string[] = []) => ({ id: 1, waiting_note: note, waiting_options: JSON.stringify(options), owner_hold: 0 });
  it('grants an access wait with the recommended option', () => {
    expect(pickAccessAnswer(row('Cần quyền đọc log/D1', ['Cấp quyền đọc log/D1 cho phiên cloud', 'Owner gửi log'])))
      .toEqual({ release: true, choice: 'Cấp quyền đọc log/D1 cho phiên cloud', imac: false });
  });
  it('sends a step only the iMac can run to the iMac', () => {
    expect(pickAccessAnswer(row('Build bản iOS cần Xcode, simulator. Cần owner/iMac chạy rel.sh')).imac).toBe(true);
    // RT-1072: a signing or key step is not physical work, so the hub grants it instead of handing it to the iMac.
    expect(pickAccessAnswer(row('Phát hành ký bằng seed bị bộ phân loại an toàn chặn. Cần owner/iMac chạy rel.sh')).imac).toBe(false);
  });
  it('leaves general and done decisions with the owner (RT-0793)', () => {
    expect(pickAccessAnswer(row('Chọn hướng kiến trúc', ['A', 'B'])).release).toBe(false);
    expect(pickAccessAnswer(row('Cần token trả phí, nâng gói', ['Đồng ý'])).release).toBe(false);
  });
  it('treats "Đã cấp khoá/token" on an access wait as the grant the hub does itself (RT-1068)', () => {
    expect(pickAccessAnswer(row('Token Fly bị thu hồi. Cấp token mới?', ['Đã cấp token Fly mới', 'Đóng cảnh báo'])))
      .toEqual({ release: true, choice: '', imac: false });
    expect(pickAccessAnswer(row('Cần khoá mới, nghiệm thu', ['Đã cấp khoá, kiểm tra lại'])).release).toBe(false);
  });
  it('reads the Fly tokens a wait names', () => {
    expect(keyNamesIn('Token Fly của acme-pms-cloudtest bị thu hồi; cần FLY_API_TOKEN_APP_ARRIVAL và CLOUDFLARE_API_TOKEN'))
      .toEqual(['FLY_API_TOKEN_APP_ARRIVAL', 'FLY_API_TOKEN_ACME_PMS_CLOUDTEST']);
  });
});

import { fullAccessActive } from '../src/services/fullAccess';
import { toolsetFor } from '../src/ai/opsAgent';
import { toolAnomalies } from '../src/services/aiAnomaly';

describe('full console access of the hub AI (RT-0857)', () => {
  const policy = { read_tools: ['orders'], write_tools: [], blocked_tools: ['pay'], full_access: true };
  it('is on unless switched off', () => {
    expect(fullAccessActive('')).toBe(true);
    expect(fullAccessActive('1')).toBe(true);
    expect(fullAccessActive('0')).toBe(false);
    expect(fullAccessActive('off')).toBe(false);
  });
  it('allows an undeclared tool but never a blocked one or the account tool', () => {
    const allowed = allowedToolNames(policy);
    expect(allowed.has('anything_new')).toBe(true);
    expect(allowed.has('pay')).toBe(false);
    expect(allowed.has('library_account_action')).toBe(false);
    expect(allowedToolNames({ ...policy, owner_mode: true }).has('library_account_action')).toBe(true);
  });
  it('keeps the declared-only behaviour when off', () => {
    const off = allowedToolNames({ ...policy, full_access: false });
    expect(off.has('anything_new')).toBe(false);
    expect(off.has('orders')).toBe(true);
  });
  it('turns tools on by default in the toolset except the blocked ones', () => {
    const [set] = toolsetFor(policy) as unknown as { default_config: { enabled: boolean }; configs: Record<string, { enabled: boolean }> }[];
    expect(set!.default_config.enabled).toBe(true);
    expect(set!.configs.pay).toEqual({ enabled: false });
    expect(set!.configs.library_account_action).toEqual({ enabled: false });
  });
  it('does not call an undeclared tool an anomaly, but a blocked one still is', () => {
    expect(toolAnomalies(policy, 'change', [{ name: 'anything_new' }])).toEqual([]);
    expect(toolAnomalies(policy, 'change', [{ name: 'pay' }])).toEqual([{ kind: 'tool_outside_policy', tool: 'pay' }]);
  });
});

import { releaseOwnerWaits, PHYSICAL } from '../src/services/ownerWaits';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { setDispatchTuning } from '../src/services/dispatchTuning';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

describe('owner waits within the AI authority (RT-0937)', () => {
  const row = (note: string, options: string[] = []) => ({ id: 1, waiting_note: note, waiting_options: JSON.stringify(options), owner_hold: 0 });
  it('keeps physical steps and acceptance with the owner', () => {
    expect(PHYSICAL.test('Cần người tại quán bật máy POS')).toBe(true);
    expect(pickOwnerAnswer(row('Cần người tại quán bật máy POS', ['Hẹn mai', 'Bỏ qua'])).release).toBe(false);
    expect(pickOwnerAnswer(row('AI nghiệm thu gửi lại 3 lần', ['Nghiệm thu với bằng chứng hiện có', 'Làm thêm'])).release).toBe(false);
    expect(pickOwnerAnswer(row('Chọn cách tách PR', ['Hai PR', 'Một PR'])).release).toBe(true);
  });

  it('answers a backlog wait without owner mode, unless switched off', async () => {
    const env = testEnv();
    const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title: 'Việc có câu hỏi' });
    await act(ctxOf(env, OWNER), made.id, 'approve');
    await env.DB.prepare("UPDATE requests SET status = 'in_progress', waiting_on = 'owner', waiting_note = 'Chọn cách tách PR', waiting_options = ? WHERE id = ?")
      .bind(JSON.stringify(['Hai PR (Recommended)', 'Một PR']), made.id).run();
    const ctx = ctxOf(env, AGENT);
    await setDispatchTuning(ctxOf(env, OWNER), { owner_wait_auto_answer: false });
    expect(await releaseOwnerWaits(ctx)).toBe(0);
    await setDispatchTuning(ctxOf(env, OWNER), { owner_wait_auto_answer: null });
    expect(await releaseOwnerWaits(ctx)).toBe(1);
    const after = await env.DB.prepare('SELECT waiting_on, waiting_note FROM requests WHERE id = ?').bind(made.id).first<{ waiting_on: string; waiting_note: string }>();
    expect(after).toMatchObject({ waiting_on: 'scheduled' });
    expect(after?.waiting_note).toContain('Hai PR (Recommended)');
  });
});
