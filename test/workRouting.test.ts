import { describe, expect, it } from 'vitest';
import { routeWork, routeText } from '../src/services/workRouting';

/** RT-0670 (ADR 0103): one case per row of the routing table. */
describe('routeWork', () => {
  it('no triage, plain feature → sonnet/medium, lead may do it', () => {
    const r = routeWork({ title: 'Thêm cột ngày tạo vào danh sách', type: 'feature', priority: 'normal' });
    expect(r).toMatchObject({ tier: 'standard', model: 'sonnet', effort: 'medium', reviewer: 'sonnet', lead_may_do: true });
  });

  it('simple triage + wording only → sonnet/low', () => {
    const r = routeWork({ title: 'Sửa chính tả trên trang chủ', type: 'change', triage_tier: 'simple' });
    expect(r).toMatchObject({ tier: 'light', model: 'sonnet', effort: 'low', reviewer: 'sonnet' });
  });

  it('docs without triage → light, but a bug never is', () => {
    expect(routeWork({ title: 'Update README', type: 'change' }).tier).toBe('light');
    expect(routeWork({ title: 'README link broken', type: 'bug' }).tier).toBe('standard');
  });

  it('strong money/security title with no triage + hard triage → opus/high; without triage Sonnet builds, Opus reviews', () => {
    for (const title of ['Hoàn tiền khi huỷ đơn', 'Payment webhook retry', 'Phân quyền cho nhân viên', 'Xoá dữ liệu khách']) {
      expect(routeWork({ title, type: 'feature', triage_tier: 'hard' })).toMatchObject({
        tier: 'critical', model: 'opus', effort: 'high', reviewer: 'opus', lead_may_do: false,
      });
      expect(routeWork({ title, type: 'feature' })).toMatchObject({ tier: 'standard', model: 'sonnet', reviewer: 'opus' });
    }
  });

  it('strong title but the pre-review read it as simple/standard → Sonnet builds, Opus reviews', () => {
    for (const triage_tier of ['simple', 'standard']) {
      expect(routeWork({ title: 'Hoàn tiền: đổi nhãn nút', type: 'change', triage_tier })).toMatchObject({
        tier: 'standard', model: 'sonnet', effort: 'medium', reviewer: 'opus', lead_may_do: true,
      });
    }
    expect(routeWork({ title: 'Hoàn tiền khi huỷ đơn', type: 'feature', triage_tier: 'hard' }).tier).toBe('critical');
  });

  it('with a pre-review only the title is scanned, the description is its job', () => {
    const r = routeWork({ title: 'Thêm cột ngày tạo', description: 'Cột nằm cạnh payment và token', type: 'feature', triage_tier: 'standard' });
    expect(r).toMatchObject({ tier: 'standard', reviewer: 'sonnet' });
  });

  it('a strong term only in the description, no pre-review → Sonnet builds, Opus reviews, not xhigh', () => {
    expect(routeWork({ title: 'Thêm cột ngày tạo', description: 'Lưu ý dữ liệu cá nhân', type: 'feature' }))
      .toMatchObject({ tier: 'standard', model: 'sonnet', reviewer: 'opus' });
    expect(routeWork({ title: 'Thêm cột', description: 'dữ liệu cá nhân', type: 'feature', triage_tier: 'hard' }).tier).toBe('hard');
  });

  it('generic words are not money (token, auth, price, tiền, bảo mật, ví dụ, tiền tố, ưu tiên)', () => {
    for (const title of ['Ưu tiên hiển thị cột tên', 'Thêm ví dụ minh hoạ', 'Đổi tiền tố mã yêu cầu', 'Show token count', 'Auth page copy', 'Hiển thị price tag', 'Trang bảo mật']) {
      expect(routeWork({ title, type: 'feature' }).tier).not.toBe('critical');
    }
    expect(routeWork({ title: 'Nạp ví điện tử', type: 'feature', triage_tier: 'hard' }).tier).toBe('critical');
  });

  it('critical incident → hard (opus/high), not xhigh', () => {
    expect(routeWork({ title: 'Trang trắng', type: 'incident', severity: 'blocker' })).toMatchObject({ tier: 'hard', effort: 'high' });
  });

  it('hard triage, compliance concern, investigation or urgent without a pre-review → opus/high', () => {
    const base = { title: 'Thêm bộ lọc', type: 'feature' };
    for (const extra of [{ triage_tier: 'hard' }, { priority: 'urgent' }, { compliance: 'concern' }, { investigation: true }]) {
      expect(routeWork({ ...base, ...extra })).toMatchObject({ tier: 'hard', model: 'sonnet', effort: 'high', reviewer: 'opus' });
    }
  });

  it('urgent alone does not make a request hard once the pre-review read it as plain', () => {
    expect(routeWork({ title: 'Thêm bộ lọc', type: 'feature', priority: 'urgent', triage_tier: 'standard' }).tier).toBe('standard');
  });

  it('migration or schema wording → hard; sync or contract wording alone is not', () => {
    expect(routeWork({ title: 'Add D1 migration for tags', type: 'feature', triage_tier: 'standard' }).tier).toBe('hard');
    expect(routeWork({ title: 'Đổi schema bảng tags', type: 'feature' }).tier).toBe('hard');
    expect(routeWork({ title: 'Đồng bộ trạng thái với hub', type: 'feature' }).tier).toBe('standard');
    expect(routeWork({ title: 'Update webhook contract docs link', type: 'feature' }).tier).not.toBe('hard');
  });

  it('a light keyword never lowers a hard triage', () => {
    expect(routeWork({ title: 'Đổi tên nhãn', type: 'change', triage_tier: 'hard' }).tier).toBe('hard');
  });

  it('brief text names the model, effort and reviewer', () => {
    const text = routeText(routeWork({ title: 'Refund flow', type: 'feature', triage_tier: 'hard' }));
    expect(text).toContain('model "opus", effort "high"');
    expect(text).toContain('reviewer model "opus"');
    expect(text).toContain('never lower it');
  });
});

describe('routing in a lead batch', () => {
  it('gives every item a route, records it, puts it in both briefs and stores the model used', async () => {
    const { dispatchBatch, recordReview } = await import('../src/services/batches');
    const { routeStats } = await import('../src/services/workRouting');
    const { createRequest } = await import('../src/services/requests');
    const { act } = await import('../src/services/workflow');
    const { FEATURE, OWNER, PARTNER, AGENT, ctxOf, testEnv } = await import('./d1');
    const env = testEnv({ FILE_LINK_SECRET: 'test-secret', CLOUD_DISPATCH_TOKEN: 'dispatch-secret' } as never);
    await env.DB.prepare("UPDATE projects SET github = 'example-org/acme-pad-order' WHERE id = 'pad-order'").run();
    for (const title of ['Thêm bộ lọc theo ngày tạo', 'Hoàn tiền khi khách huỷ lịch hẹn']) {
      const made = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, title, description: 'Mô tả đủ dài cho yêu cầu này.' });
      await act(ctxOf(env, OWNER), made.id, 'approve');
    }
    // One request per batch now: two sessions each take one; the checks run over both.
    const first = await dispatchBatch(env, () => undefined);
    const second = await dispatchBatch(env, () => undefined);
    if (first.state !== 'batch' || second.state !== 'batch') throw new Error('expected a batch');
    const batch = { ...first, items: [...first.items, ...second.items] };
    const tiers = batch.items.map((i) => i.route.tier).sort();
    expect(tiers).toEqual(['standard', 'standard']);
    expect(batch.lead_brief).toContain('Model routing (RT-0670');
    expect(second.lead_brief).toContain('reviewer opus');
    expect(batch.items.every((i) => i.brief.includes('Model route (RT-0670)'))).toBe(true);
    const routed = await env.DB.prepare('SELECT COUNT(*) AS n FROM work_routes').first<{ n: number }>();
    expect(routed?.n).toBe(2);
    const money = batch.items.find((i) => i.route.reviewer === 'opus')!;
    const id = Number(money.code.replace(/\D/g, ''));
    await recordReview(ctxOf(env, AGENT), id, { verdict: 'pass', rounds: 1, reviewer: 'opus', implementer_model: 'sonnet' });
    const stats = await routeStats(env, 7);
    expect(stats.find((s) => s.tier === 'standard' && s.reviewed === 1)).toMatchObject({ model: 'sonnet', reviewed: 1, first_round: 1 });
  });
});
