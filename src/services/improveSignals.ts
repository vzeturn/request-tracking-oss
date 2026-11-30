import type { Env } from '../env';
import { requestCode } from '../shared';
import { loopCap } from './aiLoop';
import { parsePolicy } from './opsChannel';
import { staleStandards } from '../compliance/registry';

/**
 * What the weekly self-improvement loop reads (ADR 0029): where the hub's AI stopped, failed or was overruled in the
 * last seven days, which console tools it lacked, and what it spent against its caps. Text only, no secrets.
 */

type Row = Record<string, unknown>;
const DAY_MS = 86_400_000;
const clip = (value: unknown, max: number): string => {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
};
const list = (raw: unknown): string[] => {
  try {
    const value = JSON.parse(typeof raw === 'string' && raw ? raw : '[]') as unknown;
    return Array.isArray(value) ? value.filter((t): t is string => typeof t === 'string') : [];
  } catch (error) {
    console.warn(JSON.stringify({ event: 'improve_signal_unreadable', error: String(error) }));
    return [];
  }
};
const cap = (value: string | undefined, fallback: number): number => (Number(value) > 0 ? Number(value) : fallback);

/** AI names in events: the acceptor, the auto-accept rule, and any approver whose name says AI. */
const AI_ACTOR = "(instr(a.actor, 'AI') > 0 OR a.actor = 'Hệ thống (tự nghiệm thu)')";

/** Reasons the auto-approval held requests, when that feature's column exists (ADR 0028). */
async function heldReasons(env: Env, since: string): Promise<string[]> {
  const column = await env.DB.prepare("SELECT 1 AS x FROM pragma_table_info('triage') WHERE name = 'auto_decision'").first();
  if (!column) return [];
  const { results } = await env.DB.prepare(
    `SELECT j.value AS reason, COUNT(*) AS n FROM triage t, json_each(json_extract(t.auto_decision, '$.reasons')) j
     WHERE t.created_at >= ? AND t.auto_decision <> '' AND json_valid(t.auto_decision) AND json_extract(t.auto_decision, '$.approved') = 0
     GROUP BY j.value ORDER BY n DESC LIMIT 10`,
  ).bind(since).all<Row>();
  return results.map((r) => `- ${clip(r.reason, 200)}: ${r.n} lần`);
}

export async function gatherSignals(env: Env, now: number): Promise<string> {
  const since = new Date(now - 7 * DAY_MS).toISOString();
  const month = `${new Date(now).toISOString().slice(0, 7)}-01T00:00:00.000Z`;
  const db = env.DB;
  const [projects, ops, checks, overrides, triage, spend, open] = await Promise.all([
    db.prepare(
      `SELECT p.id, p.name, o.tool_policy, (o.project_id IS NOT NULL) AS has_ops FROM projects p
       LEFT JOIN project_ops o ON o.project_id = p.id WHERE p.active = 1 ORDER BY p.sort, p.id`,
    ).all<Row>(),
    db.prepare(
      `SELECT x.request_id, x.state, x.note, x.error, x.missing_tools, r.project_id FROM ops_runs x JOIN requests r ON r.id = x.request_id
       WHERE x.created_at >= ? AND x.state IN ('needs_code', 'needs_owner', 'failed') ORDER BY x.id LIMIT 30`,
    ).bind(since).all<Row>(),
    db.prepare(
      `SELECT c.request_id, c.state, c.summary, c.missing_tools, r.project_id FROM accept_checks c JOIN requests r ON r.id = c.request_id
       WHERE c.created_at >= ? AND c.state IN ('fail', 'missing_evidence', 'failed') ORDER BY c.id LIMIT 30`,
    ).bind(since).all<Row>(),
    db.prepare(
      `SELECT e.request_id, e.kind, e.detail FROM events e
       WHERE e.created_at >= ? AND e.kind IN ('action:reject', 'action:cancel', 'action:reopen') AND instr(e.actor, 'AI') = 0
         AND EXISTS (SELECT 1 FROM events a WHERE a.request_id = e.request_id AND a.created_at <= e.created_at AND ${AI_ACTOR}
           AND ((e.kind <> 'action:reopen' AND a.kind = 'action:approve') OR (e.kind = 'action:reopen' AND a.kind = 'action:accept')))
       ORDER BY e.id LIMIT 30`,
    ).bind(since).all<Row>(),
    db.prepare(
      `SELECT recommendation, COUNT(*) AS n FROM triage WHERE created_at >= ? AND state = 'ok' AND recommendation <> ''
       GROUP BY recommendation ORDER BY n DESC LIMIT 10`,
    ).bind(since).all<Row>(),
    db.prepare('SELECT kind, SUM(cost_usd) AS usd, COUNT(*) AS calls FROM ai_usage WHERE created_at >= ? GROUP BY kind ORDER BY kind')
      .bind(month).all<Row>(),
    db.prepare(
      `SELECT id, project_id, title FROM requests WHERE origin IN ('ai_self', 'ai_grant', 'ai_roadmap', 'ai_upgrade') AND status NOT IN ('accepted', 'rejected', 'cancelled') ORDER BY id LIMIT 30`,
    ).all<Row>(),
  ]);
  const missing = new Map<string, Map<string, number>>();
  for (const row of [...ops.results, ...checks.results]) {
    for (const tool of list(row.missing_tools)) {
      const byProject = missing.get(String(row.project_id)) ?? new Map<string, number>();
      byProject.set(tool, (byProject.get(tool) ?? 0) + 1);
      missing.set(String(row.project_id), byProject);
    }
  }
  const spentBy = new Map(spend.results.map((r) => [String(r.kind), Number(r.usd)]));
  const caps: Array<[string, string[], number]> = [
    ['Xem trước yêu cầu', ['triage'], cap(env.TRIAGE_MONTHLY_USD, 20)],
    ['Trợ lý vận hành', ['ops'], cap(env.OPS_MONTHLY_USD, 20)],
    ['Kiểm tra nghiệm thu + tự nâng cấp', ['accept', 'improve'], loopCap(env)],
  ];
  const none = ['(không có)'];
  const stale = staleStandards(new Date(now));
  return [
    '# Dự án (mã · tên · bảng quản trị cho AI)',
    ...projects.results.map((p) => {
      const policy = p.has_ops ? parsePolicy(String(p.tool_policy ?? '')) : null;
      return `- ${p.id} · ${clip(p.name, 80)} · ${policy ? `có (đọc ${policy.read_tools.length}, ghi ${policy.write_tools.length} công cụ)` : 'chưa bàn giao'}`;
    }),
    '', '# Trợ lý vận hành không xong việc (7 ngày)',
    ...(ops.results.length ? ops.results.map((r) => `- ${requestCode(r.request_id as number)} [${r.project_id}] ${r.state}: ${clip(r.note || r.error, 300)}`) : none),
    '', '# Kiểm tra nghiệm thu không đạt (7 ngày)',
    ...(checks.results.length ? checks.results.map((r) => `- ${requestCode(r.request_id as number)} [${r.project_id}] ${r.state}: ${clip(r.summary, 300)}`) : none),
    '', '# Chủ dự án/người gửi đảo quyết định của AI (7 ngày)',
    ...(overrides.results.length ? overrides.results.map((r) => `- ${requestCode(r.request_id as number)} ${r.kind}: ${clip(r.detail, 150)}`) : none),
    '', '# Công cụ AI cần mà chưa có (dự án: công cụ × số lần)',
    ...(missing.size ? [...missing].map(([project, tools]) => `- ${project}: ${[...tools].map(([t, n]) => `${clip(t, 120)} × ${n}`).join('; ')}`) : none),
    '', '# Lý do tự duyệt bị giữ lại (7 ngày)', ...(await heldReasons(env, since).then((r) => (r.length ? r : none))),
    '', '# Khuyến nghị của bước xem trước (7 ngày)',
    ...(triage.results.length ? triage.results.map((r) => `- ${clip(r.recommendation, 80)}: ${r.n}`) : none),
    '', '# Chi phí AI tháng này so với trần (USD)',
    ...caps.map(([label, kinds, limit]) => `- ${label}: ${kinds.reduce((s, k) => s + (spentBy.get(k) ?? 0), 0).toFixed(2)} / ${limit}`),
    '', '# Luật/tiêu chuẩn cần rà soát lại (mã · văn bản · lý do)',
    ...(stale.length ? stale.slice(0, 15).map((e) => `- ${e.id} · ${e.citation} · ${e.reason}`) : none),
    '', '# Đề xuất nâng cấp còn mở (đừng lặp lại)',
    ...(open.results.length ? open.results.map((r) => `- ${requestCode(r.id as number)} [${r.project_id}] ${clip(r.title, 150)}`) : none),
  ].join('\n');
}
