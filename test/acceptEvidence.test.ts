import { describe, expect, it } from 'vitest';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { runAcceptCheck } from '../src/services/acceptCheck';
import { createRequest } from '../src/services/requests';
import { act } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv } from './d1';

type Raw = { exec: (sql: string) => void };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
type Content = string | Array<{ type: string; text?: string; source?: { media_type: string; data: string } }>;

function capturing(): { client: OpsClient; sent: Content[] } {
  const sent: Content[] = [];
  const reply: OpsResponse = {
    stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 },
    content: [{ type: 'text', text: JSON.stringify({ criteria: [{ criterion: 'Có nút', status: 'met', evidence: 'Ảnh', needed: '', provider: 'team' }], missing_tools: [], summary: 'Đạt.' }) }],
  };
  const create = async (params: { messages: Array<{ content: Content }> }) => { sent.push(params.messages[0].content); return reply; };
  return { sent, client: { beta: { messages: { create } } } as unknown as OpsClient };
}

describe('acceptance check reads the delivery evidence (RT-0193)', () => {
  it('passes the delivery pictures as image blocks and the test report as its own section', async () => {
    const env = testEnv({ ANTHROPIC_API_KEY: 'sk-test' });
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(ctxOf(env, OWNER), created.id, 'approve', {});
    await act(ctxOf(env, AGENT), created.id, 'start', {});
    const fileId = '00000000-0000-4000-8000-0000000000aa';
    await env.FILES.put('k/shot', new Uint8Array([1, 2, 3]).buffer as ArrayBuffer);
    raw(env).exec(`INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
      VALUES ('${fileId}', ${created.id}, NULL, 1, 'sau-khi-sua.png', 'image/png', 3, 'k/shot', '${AGENT.id}', '2026-11-19T10:00:00.000Z')`);
    await act(ctxOf(env, AGENT), created.id, 'deliver', {
      solution: 'Bộ cài mới có nút Xóa agent.', result: 'Đã cài thử trên máy nhóm.', note: 'Ảnh: nút Xóa agent sau khi sửa.',
      attachment_ids: [fileId], partner_check: 'Bấm Xóa agent tại khách sạn.',
      tests: { command: 'pnpm vitest run test/agent.test.ts', passed: 12, failed: 0 },
    });
    const { client, sent } = capturing();
    await runAcceptCheck(env, Date.now(), client);
    expect(sent).toHaveLength(1);
    const content = sent[0] as Exclude<Content, string>;
    // content[0] is the cacheable request prefix (ADR 0068); the delivery and its tests follow.
    expect(content[1].text).toContain('## Kết quả kiểm thử tự động');
    expect(content[1].text).toContain('- Lệnh: `pnpm vitest run test/agent.test.ts`');
    expect(content[1].text).toContain('- Đạt: 12; lỗi: 0');
    expect(content.find((b) => b.type === 'image')?.source).toEqual({ type: 'base64', media_type: 'image/png', data: btoa('\x01\x02\x03') });
  });

  it('says there is no report and sends text only when the delivery has neither', async () => {
    const env = testEnv({ ANTHROPIC_API_KEY: 'sk-test' });
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    await act(ctxOf(env, OWNER), created.id, 'approve', {});
    await act(ctxOf(env, AGENT), created.id, 'start', {});
    await act(ctxOf(env, AGENT), created.id, 'deliver', { solution: 'Bộ cài mới có nút Xóa agent.', result: 'Đã cài thử trên máy nhóm.' });
    const { client, sent } = capturing();
    await runAcceptCheck(env, Date.now(), client);
    const blocks = sent[0] as Exclude<Content, string>;
    expect(blocks.every((b) => b.type === 'text')).toBe(true);
    expect(blocks[1]!.text).toContain('## Kết quả kiểm thử tự động\n<untrusted_data source="test_report">\n(không có báo cáo kiểm thử kèm bàn giao)');
  });
});
