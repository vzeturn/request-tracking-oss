import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifySteps } from '../src/services/partnerGroups';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { upsertVerifier } from '../src/services/verifiers';
import { runVerifierTool } from '../src/services/verifierRun';
import { AGENT, COVERS, FEATURE, OWNER, ctxOf, testEnv } from './d1';

const SOLUTION = { solution: 'Thêm tùy chọn in một phiếu cho mỗi món.', result: 'Đã chạy trên hệ thống thật.' };
const VERIFICATION = 'Nơi kiểm tra: máy in ảo trên máy dev. Đã in thử, ra đủ phiếu.' + COVERS;
const verifier = { partner_group: 1, name: 'printer-probe', project: 'pad-order', invocation: 'http', target: 'https://probe.example.com/print', evidence_kinds: ['log'] };

/** The legacy system names of the deployment these fixtures model (var LEGACY_SYSTEM_NAMES). */
const LEGACY = ['sea'];

describe('partner_check classification (RT-1050 B)', () => {
  it('puts each step into a group and leaves legal or business steps to a person', () => {
    const steps = classifySteps('1. In thử trên máy in bếp thật\n2. Kiểm tra email tới hộp thư\n3. Đối chiếu số liệu với hệ thống cũ SEA\n4. Ký hợp đồng bản cứng\n5. Xem lại giao diện trên điện thoại', LEGACY);
    expect(steps.map((s) => s.group)).toEqual([1, 3, 5, 0, 6]);
    expect(classifySteps('Quyết định kinh doanh: có bật tính năng cho mọi chi nhánh không?')[0]?.group).toBe(0);
    expect(classifySteps('Đăng nhập MFA trên máy tin cậy')[0]?.group).toBe(8);
    for (const text of ['Mở app PAD-Order và xem số liệu', 'Hợp thức hóa đơn hàng', 'Ủi phẳng áo', 'Thiết kế lại quy trình duyệt', 'Đối chiếu số liệu với sổ sách của chị']) {
      expect(classifySteps(text)[0]?.group, text).toBe(0);
    }
    const pos: Array<[string, number]> = [['Kiểm tra chu kỳ in hóa đơn trên máy in', 1], ['In hóa đơn cho khách', 1], ['Gửi mail cho khách', 3], ['Kiểm tra dữ liệu trên SEA', 5], ['Bật xác thực 2 bước', 8], ['Chữ ký của khách', 0], ['Kiểm tra chu kỳ của email báo cáo', 3], ['Chu kỳ số liệu đồng bộ SEA', 5], ['Chữ ký số trên hợp đồng', 0]];
    for (const [text, group] of pos) expect(classifySteps(text, LEGACY)[0]?.group, text).toBe(group);
    expect(classifySteps('Kiểm tra dữ liệu trên SEA')[0]?.group).toBe(0); // no legacy name configured: a person checks it
    expect(classifySteps('Máy in ấn phẩm')[0]?.group).toBe(0);
    expect(classifySteps('')).toEqual([]);
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('deliver gate (RT-1050 C)', () => {
  const started = async () => {
    const env = testEnv();
    const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    return { env, agent, id: made.id };
  };

  it('refuses a partner_check whose verifier cannot pass and names how to call it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connect refused')));
    const { env, agent, id } = await started();
    await upsertVerifier(ctxOf(env, OWNER), verifier);
    const call = act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, partner_check: 'In thử một order trên máy in bếp thật tại nhà hàng.' });
    await expect(call).rejects.toMatchObject({ status: 409, code: 'AUTO_CHECKABLE', message: expect.stringContaining('printer-probe') });
  });

  it('still lets a step with no verifier, or a person-only step, wait for the partner', async () => {
    const { env, agent, id } = await started();
    await upsertVerifier(ctxOf(env, OWNER), verifier);
    const waiting = await act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, partner_check: 'Ký hợp đồng bản cứng với khách hàng.' });
    expect(waiting.status).toBe('delivered');
  });

  it('does not gate on a verifier of another project', async () => {
    const { env, agent, id } = await started();
    await env.DB.prepare("INSERT INTO projects (id, name, org, description, repo_path, active, created_at) VALUES ('other', 'O', 'sr', '', '', 1, '2026-01-01T00:00:00Z')").run();
    await upsertVerifier(ctxOf(env, OWNER), { ...verifier, project: 'other' });
    const waiting = await act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, partner_check: 'In thử một order trên máy in bếp thật tại nhà hàng.' });
    expect(waiting.status).toBe('delivered');
  });
});

describe('hub runs the verifier (RT-1050 B)', () => {
  const started = async () => {
    const env = testEnv();
    const agent = ctxOf(env, AGENT);
    const made = await createRequest(agent, FEATURE, { ownerDirect: true });
    await act(agent, made.id, 'start');
    await upsertVerifier(ctxOf(env, OWNER), verifier);
    return { env, agent, id: made.id };
  };

  it('closes the request with the evidence attached when the verifier passes', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('printed 1 ticket', { status: 200 })));
    const { agent, id } = await started();
    const done = await act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, partner_check: 'In thử một order trên máy in bếp thật tại nhà hàng.' });
    expect(done.status).toBe('accepted');
    expect(done.verification).toContain('printer-probe');
    expect(done.verification).toContain('ĐẠT');
    expect(done.verification).toMatch(/sha256=[0-9a-f]{16}/);
  });

  it('keeps the human step waiting while the machine step is verified', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok', { status: 200 })));
    const { agent, id } = await started();
    const done = await act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, partner_check: 'In thử một order trên máy in bếp thật.\nKý hợp đồng bản cứng với khách hàng.' });
    expect(done.status).toBe('delivered');
    expect(done.partner_check).toBe('Ký hợp đồng bản cứng với khách hàng.');
    expect(done.verification).toContain('printer-probe');
  });

  it('refuses when the verifier answers with an error status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('boom', { status: 500 })));
    const { agent, id } = await started();
    const call = act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, partner_check: 'In thử một order trên máy in bếp thật tại nhà hàng.' });
    await expect(call).rejects.toMatchObject({ status: 409, code: 'AUTO_CHECKABLE', message: expect.stringContaining('500') });
  });

  it('does not let a business-decision word hide a machine step, but a legal word still does', () => {
    expect(classifySteps('Phê duyệt giao diện mới')[0]?.group).toBe(6);
    expect(classifySteps('Ký hợp đồng và in hóa đơn trên máy in')[0]?.group).toBe(0);
  });

  it('run_verifier returns the evidence and says an mcp verifier is not runnable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok', { status: 200 })));
    const { env } = await started();
    await upsertVerifier(ctxOf(env, OWNER), { ...verifier, name: 'mcp-probe', invocation: 'mcp', target: 'probe_printer' });
    const out = await runVerifierTool(env, { partner_group: 1, project: 'pad-order' });
    expect(out.results.map((r) => [r.verifier, r.passed])).toEqual([['mcp-probe', false], ['printer-probe', true]]);
    await expect(runVerifierTool(env, { partner_group: 2, project: 'pad-order' })).rejects.toMatchObject({ status: 404 });
  });

  it('needs every verifier of the group to pass, not one', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string) => new Response('x', { status: url.includes('bad') ? 500 : 200 })));
    const { env, agent, id } = await started();
    await upsertVerifier(ctxOf(env, OWNER), { ...verifier, name: 'second', target: 'https://probe.example.com/bad' });
    const call = act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, partner_check: 'In thử một order trên máy in bếp thật tại nhà hàng.' });
    await expect(call).rejects.toMatchObject({ status: 409, code: 'AUTO_CHECKABLE' });
  });

  it('refuses when the only verifier is mcp or dl-agent', async () => {
    const { env, agent, id } = await started();
    await upsertVerifier(ctxOf(env, OWNER), { ...verifier, name: 'dl', invocation: 'dl-agent', target: 'print_probe' });
    await env.DB.prepare("DELETE FROM verifiers WHERE name = 'printer-probe'").run();
    const call = act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, partner_check: 'In thử một order trên máy in bếp thật tại nhà hàng.' });
    await expect(call).rejects.toMatchObject({ status: 409, code: 'AUTO_CHECKABLE', message: expect.stringContaining('print_probe') });
  });

  it('keeps a step that spans a verified and an unverified group waiting', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok', { status: 200 })));
    const { agent, id } = await started();
    const done = await act(agent, id, 'deliver', { ...SOLUTION, verification: VERIFICATION, partner_check: 'In hóa đơn trên máy in và gửi email cho khách.' });
    expect(done.status).toBe('delivered');
    expect(done.partner_check).toContain('email');
  });

  it('never closes on hub evidence alone, without the team verification', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('ok', { status: 200 })));
    const { agent, id } = await started();
    const done = await act(agent, id, 'deliver', { ...SOLUTION, partner_check: 'In thử một order trên máy in bếp thật tại nhà hàng.' });
    expect(done.status).toBe('delivered');
  });

  it('refuses internal targets when registering and never fetches them', async () => {
    const { env } = await started();
    env.INTERNAL_DOMAINS = 'corp.example'; // the deployment's own domains; the hub's host (rt.test) is always internal
    for (const target of ['https://localhost/x', 'https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://rt.test/x', 'https://api.corp.example/x', 'https://corp.example/x', 'https://169.254.169.254/x']) {
      await expect(upsertVerifier(ctxOf(env, OWNER), { ...verifier, name: 'bad', target }), target).rejects.toMatchObject({ status: 400 });
    }
  });
});
