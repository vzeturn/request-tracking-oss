import { describe, expect, it } from 'vitest';
import { TRIAGE_SYSTEM } from '../src/ai/triager';
import { applicable, complianceContext, staleStandards, standardsDigest, topicsOf } from '../src/compliance/registry';
import { AREAS, STANDARDS, TOPICS } from '../src/compliance/standards';
import { getStandards } from '../src/mcp/standardsTools';
import { staleKnowledge } from '../src/platform/designKnowledge';
import { TOOLS } from '../src/mcp/tools';
import { createRequest, getRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import type { Actor } from '../src/env';
import type { Ctx } from '../src/services/context';
import { FEATURE, OWNER, PARTNER, testEnv } from './d1';

describe('standards registry', () => {
  it('has unique ids, known areas/topics and consistent replacements', () => {
    const ids = STANDARDS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of STANDARDS) {
      expect(AREAS).toContain(s.area);
      for (const t of s.topics) expect(TOPICS).toContain(t);
      expect(s.rules.length).toBeGreaterThan(0);
      for (const r of s.replaces) expect(STANDARDS.find((x) => x.id === r)?.status).toBe('superseded');
      if (s.status === 'superseded') {
        const by = STANDARDS.find((x) => x.id === s.replaced_by);
        expect(by && by.status !== 'superseded').toBe(true);
        expect(by?.replaces).toContain(s.id);
      }
    }
  });

  it('never applies superseded texts and names them as replaced', () => {
    expect(applicable().some((s) => s.id === 'vn-nd-13-2023' || s.id === 'vn-nd-123-2020')).toBe(false);
    const digest = standardsDigest();
    expect(digest).toContain('Nghị định 356/2025/NĐ-CP');
    expect(digest).toContain('Nghị định 254/2026/NĐ-CP');
    expect(digest).toMatch(/Nghị định 13\/2023\/NĐ-CP → thay bằng Nghị định 356\/2025\/NĐ-CP/);
    expect(digest).toMatch(/Nghị định 123\/2020\/NĐ-CP → thay bằng Nghị định 254\/2026\/NĐ-CP/);
  });

  it('puts the digest and the approval duty in the triage prompt, with no outdated rule bullet', () => {
    expect(TRIAGE_SYSTEM).toContain('[vn-pdpl-2025]');
    expect(TRIAGE_SYSTEM).toContain('Tuân thủ không được miễn bởi việc duyệt');
    expect(TRIAGE_SYSTEM).not.toContain('Nghị định 123/2020, 70/2025');
    expect(TRIAGE_SYSTEM).not.toContain('Luật Bảo vệ dữ liệu cá nhân 2025, Nghị định 13/2023');
  });

  it('detects topics and keeps routine text free of compliance rules', () => {
    expect(topicsOf('Xuất danh sách khách kèm số CCCD và xuất hoá đơn VAT')).toEqual(expect.arrayContaining(['personal_data', 'invoice']));
    expect(complianceContext('Sửa lỗi chính tả')).toBe('');
    expect(complianceContext('Lưu số thẻ thanh toán của khách')).toContain('[pci-dss-4]');
  });

  it('reports unverified, overdue and newly effective entries as stale', () => {
    const now = new Date('2026-11-18T00:00:00Z');
    const stale = staleStandards(now);
    expect(stale.some((s) => s.id === 'pci-dss-4')).toBe(false);
    expect(staleStandards(new Date('2027-12-01T00:00:00Z')).find((s) => s.id === 'pci-dss-4')?.reason).toContain('quá hạn rà soát');
    expect(stale.some((s) => s.id === 'vn-nd-356-2025')).toBe(false);
    expect(staleStandards(new Date('2027-06-01T00:00:00Z')).some((s) => s.id === 'vn-nd-356-2025')).toBe(true);
    expect(staleStandards(new Date('2027-05-01T00:00:00Z')).find((s) => s.id === 'us-ada-title2')?.reason).toContain('đã đến ngày áp dụng');
  });

  it('serves get_standards over MCP', async () => {
    expect(TOOLS.some((t) => t.name === 'get_standards')).toBe(true);
    const old = await getStandards({ id: 'vn-nd-13-2023' }) as { use_instead?: { id: string } };
    expect(old.use_instead?.id).toBe('vn-nd-356-2025');
    const byText = await getStandards({ text: 'Thêm khai báo tạm trú khách nước ngoài' }) as { topics: string[]; digest: string };
    expect(byText.topics).toContain('accommodation');
    expect(byText.digest).toContain('[vn-tt-87-2026]');
  });
});

describe('approval never waives compliance', () => {
  const setup = () => {
    const env = testEnv();
    const as = (actor: Actor): Ctx => ({ env, actor, defer: () => undefined });
    const exec = (sql: string) => (env.DB as unknown as { raw: { exec: (s: string) => void } }).raw.exec(sql);
    return { as, exec };
  };

  it('writes the cut scope as a comment when the pre-review flagged a violation', async () => {
    const { as, exec } = setup();
    const made = await createRequest(as(PARTNER), FEATURE);
    exec(`INSERT INTO triage (request_id, request_updated_at, state, compliance, compliance_note, created_at)
      VALUES (${made.id}, 'x', 'ok', 'violation', 'Loại khỏi phạm vi: lưu CVV. Cách làm tuân thủ: token của cổng thanh toán.', '2026-11-18T00:00:00Z')`);
    await act(as(OWNER), made.id, 'approve', {});
    const detail = await getRequest(as(OWNER), made.id);
    const body = detail.comments.map((c) => c.body).join('\n');
    expect(body).toContain('Duyệt kèm điều kiện tuân thủ');
    expect(body).toContain('Loại khỏi phạm vi: lưu CVV');
  });

  it('adds nothing when the reading was ok', async () => {
    const { as, exec } = setup();
    const made = await createRequest(as(PARTNER), FEATURE);
    exec(`INSERT INTO triage (request_id, request_updated_at, state, compliance, created_at) VALUES (${made.id}, 'x', 'ok', 'ok', '2026-11-18T00:00:00Z')`);
    await act(as(OWNER), made.id, 'approve', {});
    const detail = await getRequest(as(OWNER), made.id);
    expect(detail.comments.some((c) => c.body.includes('Duyệt kèm điều kiện tuân thủ'))).toBe(false);
  });
});

describe('RT-0397 re-verification', () => {
  const IDS = ['vn-consumer-2023', 'vn-e-transactions-2023', 'vn-nd-52-2024', 'eu-nis2', 'us-nist-csf-2', 'iso-27001-2022', 'pci-dss-4',
    'design-systems', 'store-policies', 'engineering-practice', 'iso-20000-1-2018', 'itil-4', 'iso-10002-2018', 'iso-42001-2023'];
  const KNOWLEDGE_IDS = ['design-tokens', 'continuous-discovery', 'dora', 'pmbok'];

  it('has none of the 18 re-checked ids stale on 2026-11-28', () => {
    const now = new Date('2026-11-28');
    for (const id of IDS) expect(STANDARDS.find((s) => s.id === id)?.verified_at).toBe('2026-11-21');
    const stale = staleStandards(now).map((x) => x.id);
    for (const id of IDS) expect(stale).not.toContain(id);
    const staleK = staleKnowledge(now).map((x) => x.id);
    for (const id of KNOWLEDGE_IDS) expect(staleK).not.toContain(id);
  });
});
