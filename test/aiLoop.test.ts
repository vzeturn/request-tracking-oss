import { describe, expect, it } from 'vitest';
import { acceptFileTool } from '../src/services/acceptFiles';
import { acceptRepoChangesTool, acceptRepoTool } from '../src/services/acceptRepoEvidence';
import { acceptLessonsTool } from '../src/services/acceptLessons';
import { acceptCommentsTool } from '../src/services/acceptRequestComments';
import type { OpsClient, OpsResponse } from '../src/ai/opsAgent';
import type { Env } from '../src/env';
import { runAcceptCheck } from '../src/services/acceptCheck';
import { fileProposal, normaliseTitle } from '../src/services/aiLoop';
import { runAutoAccept } from '../src/services/autoAccept';
import { buildOpsEvidence, redact } from '../src/services/evidence';
import { handoverProject } from '../src/services/opsChannel';
import { runOpsAgent } from '../src/services/opsAgent';
import { createRequest, getRequest } from '../src/services/requests';
import { IMPROVE_LATE_MS, runSelfImprove, weekKey } from '../src/services/selfImprove';
import { act, answerOption } from '../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, ctxOf, testEnv, COVERS } from './d1';

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const TOKEN = 'root-key-SECRET-12345';
const HANDOVER = {
  project_id: 'pad-order', mcp_url: 'https://ops.example.com/mcp', mcp_token: TOKEN,
  read_tools: ['find_order'], write_tools: ['reprint_ticket'], blocked_tools: [], runbook: 'Tra đơn bằng find_order.',
  summary: 'PDA Order.', changes: 'Bàn giao.',
};
const HOUR = 3_600_000;

const loopEnv = (overrides: Partial<Env> = {}): Env => testEnv({ OPS_VAULT_KEY: VAULT_KEY, ANTHROPIC_API_KEY: 'sk-test', ...overrides });
type Raw = { exec: (sql: string) => void; prepare: (sql: string) => { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } };
const raw = (env: Env): Raw => (env.DB as unknown as { raw: Raw }).raw;
const R2 = (env: Env) => (env.FILES as unknown as { store: Map<string, { bytes: ArrayBuffer }> }).store;

function fakeClient(responses: OpsResponse[]) {
  const calls: Array<Record<string, unknown>> = [];
  const client: OpsClient = {
    beta: { messages: { create: async (params) => {
      calls.push(params as unknown as Record<string, unknown>);
      return responses[Math.min(calls.length - 1, responses.length - 1)]!;
    } } },
  };
  return { client, calls };
}

const textReply = (body: unknown, extra: OpsResponse['content'] = []): OpsResponse => ({
  stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 200 },
  content: [...extra, { type: 'text', text: JSON.stringify(body) }],
});

const verdict = (overall: string, status = overall === 'pass' ? 'met' : 'unverifiable', missingTools: string[] = []) => textReply({
  criteria: [{ criterion: 'Order 3 món in 1 phiếu tổng và 3 phiếu món', status, evidence: status === 'met' ? 'Kết quả ghi rõ đã in thử tại máy bếp.' : 'Không có ảnh hay nơi kiểm tra.' }],
  overall, missing: overall === 'pass' ? [] : ['Ảnh phiếu in thử tại máy bếp'], missing_tools: missingTools, summary: 'Đã đối chiếu tiêu chí.',
});

async function delivered(env: Env, ownerDirect = false): Promise<number> {
  const created = ownerDirect
    ? await createRequest(ctxOf(env, AGENT), FEATURE, { ownerDirect: true })
    : await createRequest(ctxOf(env, PARTNER), FEATURE);
  if (!ownerDirect) await act(ctxOf(env, OWNER), created.id, 'approve', {});
  await act(ctxOf(env, AGENT), created.id, 'start', {});
  await act(ctxOf(env, AGENT), created.id, 'deliver', { solution: 'Thêm phiếu món sau phiếu tổng.', result: 'In ra 1 phiếu tổng và 3 phiếu món.' });
  return created.id;
}

const redeliver = async (env: Env, id: number): Promise<void> => {
  await act(ctxOf(env, AGENT), id, 'deliver', { solution: 'Bổ sung bằng chứng in thử.', result: 'In ra 1 phiếu tổng và 3 phiếu món.' });
};

describe('evidence', () => {
  it('masks the console key and key-shaped strings', () => {
    const text = buildOpsEvidence({
      code: 'RT-0001', at: '2026-11-18T00:00:00Z', model: 'm', verification: 'Đã tra đơn.', actions: [],
      tools: [{ name: 'find_order', input: `{"token":"${TOKEN}"}`, result: `ok Bearer abc.def password=hunter2 ${TOKEN}`, isError: false, at: '2026-11-18T00:00:01Z' }],
    }, [TOKEN]);
    expect(text).toContain('find_order');
    expect(text).toContain('2026-11-18T00:00:01Z');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('abc.def');
    expect(redact('api_key: sk-abcdef123456')).not.toContain('sk-abcdef123456');
  });

  it('ops agent stores an evidence file without the key and references it in verification', async () => {
    const env = loopEnv();
    raw(env).exec("INSERT INTO settings (key, value, updated_at) VALUES ('ai_full_access', '0', '2026-11-23')"); // connector path (RT-0859)
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    raw(env).exec(`INSERT INTO triage (request_id, request_updated_at, state, handling, created_at) VALUES (${created.id}, 'x', 'ok', 'ops', '2026-11-18T00:00:00Z')`);
    await act(ctxOf(env, OWNER), created.id, 'approve', {});
    await handoverProject(ctxOf(env, AGENT), HANDOVER);
    const { client } = fakeClient([textReply(
      { outcome: 'done', answer: 'Đã in lại.', verification: `Tra đơn B12 thấy 3 phiếu đã in (khoá ${TOKEN}).${COVERS}`, actions: [], owner_question: '', owner_options: [], missing_tools: [] },
      [
        { type: 'mcp_tool_use', id: 'u1', name: 'find_order', input: { table: 'B12' } },
        { type: 'mcp_tool_result', tool_use_id: 'u1', is_error: false, content: [{ type: 'text', text: `Đơn B12 auth=${TOKEN}` }] },
      ],
    )]);
    expect(await runOpsAgent(env, Date.now(), client)).toMatchObject({ state: 'done' });
    const detail = await getRequest(ctxOf(env, OWNER), created.id);
    const file = detail.attachments.find((a) => a.filename.endsWith('.md'));
    expect(file).toBeDefined();
    expect(detail.verification).toContain(file!.filename);
    const stored = [...R2(env).values()].map((v) => new TextDecoder().decode(v.bytes)).join('\n');
    expect(stored).toContain('find_order');
    expect(stored).not.toContain(TOKEN);
  });

  it('ops agent refuses to deliver a done with nothing verified', async () => {
    const env = loopEnv();
    const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
    raw(env).exec(`INSERT INTO triage (request_id, request_updated_at, state, handling, created_at) VALUES (${created.id}, 'x', 'ok', 'ops', '2026-11-18T00:00:00Z')`);
    await act(ctxOf(env, OWNER), created.id, 'approve', {});
    await handoverProject(ctxOf(env, AGENT), HANDOVER);
    const { client } = fakeClient([textReply({ outcome: 'done', answer: 'Xong.', verification: '', actions: [], owner_question: '', owner_options: [], missing_tools: [] })]);
    expect(await runOpsAgent(env, Date.now(), client)).toMatchObject({ state: 'failed' });
    expect((await getRequest(ctxOf(env, OWNER), created.id)).status).toBe('approved');
  });
});

describe('AI acceptance check', () => {
  it('accepts an owner-direct delivery that passes, with a table comment and an evidence file', async () => {
    const env = loopEnv();
    const id = await delivered(env, true);
    const { client, calls } = fakeClient([verdict('pass')]);
    expect(await runAcceptCheck(env, Date.now(), client)).toMatchObject({ request: id, state: 'pass', action: 'accepted' });
    const detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.status).toBe('accepted');
    const table = detail.comments.find((c) => c.body.includes('AI kiểm tra nghiệm thu'));
    expect(table?.internal).toBe(false);
    expect(table?.author).toBe('Trợ lý AI (nghiệm thu)');
    expect(detail.attachments.some((a) => a.filename.includes('ai-kiem-tra-nghiem-thu'))).toBe(true);
    expect(calls[0]!.mcp_servers).toBeUndefined();
    expect(await runAcceptCheck(env, Date.now(), client)).toMatchObject({ skipped: 'idle' });
  });

  it('uses read tools only of the project console', async () => {
    const env = loopEnv();
    await handoverProject(ctxOf(env, AGENT), HANDOVER);
    await delivered(env);
    const { client, calls } = fakeClient([verdict('pass')]);
    await runAcceptCheck(env, Date.now(), client);
    // The console's read tools, plus the hub's own read-only file reader (RT-0395).
    expect(calls[0]!.tools).toEqual([
      { type: 'mcp_toolset', mcp_server_name: 'project_admin', default_config: { enabled: false }, configs: { find_order: { enabled: true } } },
      acceptFileTool,
      acceptRepoTool,
      acceptRepoChangesTool,
      acceptCommentsTool,
      acceptLessonsTool,
    ]);
  });

  it('keeps a partner pass for the partner but shortens the auto-accept window', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    const { client } = fakeClient([verdict('pass')]);
    expect(await runAcceptCheck(env, Date.now(), client)).toMatchObject({ action: 'pass_noted' });
    expect((await getRequest(ctxOf(env, OWNER), id)).status).toBe('delivered');
    const now = Date.now();
    expect(await runAutoAccept(env, now)).toMatchObject({ noticed: 1 });
    expect(await runAutoAccept(env, now + 25 * HOUR)).toMatchObject({ accepted: 1 });
    expect((await getRequest(ctxOf(env, OWNER), id)).status).toBe('accepted');
  });

  it('a delivery without a pass still waits the full days', async () => {
    const env = loopEnv();
    await delivered(env);
    const now = Date.now();
    expect(await runAutoAccept(env, now + 25 * HOUR)).toMatchObject({ noticed: 0, accepted: 0 });
  });

  it('a pass never overrides a verdict with an unmet criterion', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    const { client } = fakeClient([verdict('pass', 'not_met')]);
    expect(await runAcceptCheck(env, Date.now(), client)).toMatchObject({ state: 'fail', action: 'sent_back' });
    expect((await getRequest(ctxOf(env, OWNER), id)).status).toBe('in_progress');
  });

  it('sends missing evidence back twice, then hands the third to the owner', async () => {
    const env = loopEnv();
    const id = await delivered(env);
    const { client } = fakeClient([verdict('missing_evidence')]);
    expect(await runAcceptCheck(env, Date.now(), client)).toMatchObject({ action: 'sent_back' });
    let detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.status).toBe('in_progress');
    expect(detail.comments.some((c) => c.body.includes('Ảnh phiếu in thử'))).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    await redeliver(env, id);
    expect(await runAcceptCheck(env, Date.now(), client)).toMatchObject({ action: 'sent_back' });
    await new Promise((r) => setTimeout(r, 5));
    await redeliver(env, id);
    expect(await runAcceptCheck(env, Date.now(), client)).toMatchObject({ action: 'to_owner' });
    detail = await getRequest(ctxOf(env, OWNER), id);
    expect(detail.status).toBe('in_progress');
    expect(detail.waiting_on).toBe('owner');
    expect(detail.waiting_options.length).toBeGreaterThanOrEqual(2);
    // The owner takes the delivery as it is: the next hand-over is theirs to accept, not checked a fourth time.
    await answerOption(ctxOf(env, OWNER), id, 0);
    await new Promise((r) => setTimeout(r, 5));
    await redeliver(env, id);
    expect(await runAcceptCheck(env, Date.now(), client)).toMatchObject({ skipped: 'idle' });
    expect((await getRequest(ctxOf(env, OWNER), id)).status).toBe('delivered');
  });

  it('skips silently without a key or over the monthly cap', async () => {
    const env = loopEnv({ ACCEPT_MONTHLY_USD: '1' });
    await delivered(env);
    expect(await runAcceptCheck(env, Date.now(), null)).toMatchObject({ skipped: 'no_key' });
    raw(env).exec(`INSERT INTO ai_usage (kind, model, cost_usd, created_at) VALUES ('accept', 'm', 1.2, '${new Date().toISOString()}')`);
    const { client, calls } = fakeClient([verdict('pass')]);
    expect(await runAcceptCheck(env, Date.now(), client)).toMatchObject({ skipped: 'budget' });
    expect(calls).toHaveLength(0);
  });
});

const proposals = (items: Array<Record<string, unknown>>) => textReply({ proposals: items });
const PROPOSAL = {
  project_id: 'pad-order', title: 'Bật công cụ đọc lịch sử in phiếu cho trợ lý', priority: 'normal',
  description: 'Trợ lý vận hành ba lần không kiểm tra được phiếu đã in vì thiếu công cụ đọc lịch sử in.',
  business_reason: 'Giảm việc làm tay cho các yêu cầu in lại phiếu.', acceptance_criteria: 'Trợ lý đọc được lịch sử in phiếu qua bảng quản trị.',
  owner_provides: 'Khoá bảng quản trị có quyền đọc lịch sử in.',
};
const MONDAY = Date.parse('2026-11-16T02:00:00Z');

describe('self-improvement loop', () => {
  it('runs once a week from Monday 01:00 UTC', () => {
    expect(weekKey(Date.parse('2026-11-16T00:30:00Z'))).toBe('2026-11-09');
    expect(weekKey(Date.parse('2026-11-16T01:00:00Z'))).toBe('2026-11-16');
    expect(weekKey(Date.parse('2026-11-22T23:59:00Z'))).toBe('2026-11-16');
  });

  it('files a proposal that needs access as a high-priority ai_grant request, at most once per week', async () => {
    const env = loopEnv();
    const { client, calls } = fakeClient([proposals([PROPOSAL, { ...PROPOSAL, project_id: 'no-such', title: 'Dự án không tồn tại nào đó' }])]);
    const run = await runSelfImprove(env, MONDAY, client);
    expect(run.filed).toHaveLength(1);
    const row = raw(env).prepare('SELECT status, priority, origin, origin_key, requester_name FROM requests WHERE id = ?').get(run.filed[0]) as Record<string, string>;
    expect(row).toMatchObject({ status: 'submitted', priority: 'high', origin: 'ai_grant', origin_key: normaliseTitle(PROPOSAL.title), requester_name: 'Trợ lý AI (tự nâng cấp)' });
    const detail = await getRequest(ctxOf(env, OWNER), run.filed[0]!);
    expect(detail.description).toContain('Khoá bảng quản trị');
    expect(await runSelfImprove(env, MONDAY + 3 * HOUR, client)).toMatchObject({ skipped: 'not_due' });
    expect(calls).toHaveLength(1);
    expect(String((calls[0]!.messages as Array<{ content: string }>)[0]!.content)).toContain('pad-order');
  });

  it('files a proposal that needs nothing as an ai_self request at its own priority', async () => {
    const env = loopEnv();
    const filed = await fileProposal(env, { ...PROPOSAL, owner_provides: '', priority: 'normal' });
    const row = raw(env).prepare('SELECT priority, origin FROM requests WHERE id = ?').get(filed.id) as Record<string, string>;
    expect(row).toEqual({ priority: 'normal', origin: 'ai_self' });
  });

  it('dedupes against open requests of the same project', async () => {
    const env = loopEnv();
    const { client } = fakeClient([proposals([PROPOSAL])]);
    expect((await runSelfImprove(env, MONDAY, client)).filed).toHaveLength(1);
    const again = await runSelfImprove(env, MONDAY + 7 * 24 * HOUR, client);
    expect(again).toMatchObject({ filed: [], duplicates: 1 });
    expect(await fileProposal(env, { ...PROPOSAL, title: 'Bật công cụ đọc lịch sử in phiếu cho trợ lý AI' })).toMatchObject({ reason: 'duplicate' });
  });

  it('leaves the week unclaimed when the cron round is already late, so the next round makes the call', async () => {
    const env = loopEnv();
    const { client, calls } = fakeClient([proposals([PROPOSAL])]);
    expect(await runSelfImprove(env, MONDAY, client, () => IMPROVE_LATE_MS + 1)).toMatchObject({ skipped: 'late' });
    expect(calls).toHaveLength(0);
    expect((await runSelfImprove(env, MONDAY + 5 * 60_000, client, () => 0)).filed).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('skips without a key or over the cap, without spending the week', async () => {
    const env = loopEnv({ ACCEPT_MONTHLY_USD: '1' });
    expect(await runSelfImprove(env, MONDAY, null)).toMatchObject({ skipped: 'no_key' });
    raw(env).exec(`INSERT INTO ai_usage (kind, model, cost_usd, created_at) VALUES ('improve', 'm', 2, '2026-11-02T00:00:00Z')`);
    const { client, calls } = fakeClient([proposals([PROPOSAL])]);
    expect(await runSelfImprove(env, MONDAY, client)).toMatchObject({ skipped: 'budget' });
    expect(calls).toHaveLength(0);
  });

  it('files a gap at once as an approved permission request open to iMac and cloud, once (RT-0427, RT-0451)', async () => {
    const env = loopEnv();
    raw(env).exec("INSERT INTO settings (key, value, updated_at) VALUES ('ai_full_access', '0', '2026-11-23')"); // connector path (RT-0859)
    await handoverProject(ctxOf(env, AGENT), HANDOVER);
    const blocked = async (priority: string): Promise<number> => {
      const created = await createRequest(ctxOf(env, PARTNER), { ...FEATURE, priority });
      raw(env).exec(`INSERT INTO triage (request_id, request_updated_at, state, handling, created_at) VALUES (${created.id}, 'x', 'ok', 'ops', '2026-11-18T00:00:00Z')`);
      await act(ctxOf(env, OWNER), created.id, 'approve', {});
      return created.id;
    };
    const needs = textReply({ outcome: 'needs_code', answer: 'Thiếu công cụ.', verification: '', actions: [], owner_question: '', owner_options: [], missing_tools: ['read_print_history'] });
    const high = await blocked('high');
    await runOpsAgent(env, Date.now(), fakeClient([needs]).client);
    const gaps = () => raw(env).prepare("SELECT id, status, priority, description, requires_imac FROM requests WHERE origin = 'ai_grant'").all() as Array<Record<string, string>>;
    expect(gaps()).toHaveLength(1);
    expect(gaps()[0]).toMatchObject({ status: 'approved', priority: 'high', requires_imac: 0 });
    expect(gaps()[0]!.description).toContain(`RT-${String(high).padStart(4, '0')}`);
    await blocked('high');
    await runOpsAgent(env, Date.now(), fakeClient([needs]).client);
    expect(gaps()).toHaveLength(1);
    await blocked('normal');
    await runOpsAgent(env, Date.now(), fakeClient([needs]).client);
    expect(gaps()).toHaveLength(1);
  });
});
