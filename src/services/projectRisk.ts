import type { Env } from '../env';
import { loadTuning, type DispatchTuning } from './dispatchTuning';

/**
 * Quality risk of a project (RT-1046, ADR 0129). The score is the share of the requests delivered in the last 14 days that
 * came back: reopened after their delivery, or failed a review round. At or over `risk_threshold_pct` the project is
 * `elevated`: its reviewer is Opus (workRouting), a delivery needs a live check (e2e or probe) in its verification
 * (riskDeliverGap) and its batches are capped (riskCaps). Under `risk_clear_pct` it returns to `normal`. Between the two the
 * level stays (hysteresis). Every change of level is a row in project_risk_events with the score and the reason.
 * The thresholds are runtime settings (dispatch_tuning); the scores are read over MCP with project_quality_risk.
 */
export const RISK_WINDOW_DAYS = 14;
export type RiskLevel = 'normal' | 'elevated';
export interface RiskRow {
  project_id: string; project_name: string; level: RiskLevel; score_pct: number | null; delivered: number; troubled: number; since: string;
}
interface Measured { project_id: string; project_name: string; delivered: number; troubled: number }

const DAY_MS = 86_400_000;
const pct = (n: number): string => `${(Math.round(n * 10) / 10).toString().replace('.', ',')}%`;

/** The level after seeing a score; `reason` is set only when the level changes. Pure. */
export function nextLevel(
  current: RiskLevel, delivered: number, troubled: number, tuning: Pick<DispatchTuning, 'risk_threshold_pct' | 'risk_clear_pct' | 'risk_min_deliveries'>,
): { level: RiskLevel; reason: string } {
  const score = delivered > 0 ? (troubled / delivered) * 100 : 0;
  const sample = `${troubled}/${delivered} yêu cầu giao trong ${RISK_WINDOW_DAYS} ngày phải làm lại`;
  if (current === 'normal' && delivered >= tuning.risk_min_deliveries && score >= tuning.risk_threshold_pct) {
    return {
      level: 'elevated',
      reason: `Tỷ lệ làm lại ${pct(score)} (${sample}) đạt ngưỡng ${tuning.risk_threshold_pct}%: reviewer nâng lên Opus, bắt buộc kiểm tra trên sản phẩm đang chạy (e2e hoặc probe) trước deliver, giảm cỡ lô.`,
    };
  }
  if (current === 'elevated' && score < tuning.risk_clear_pct && (delivered === 0 || delivered >= tuning.risk_min_deliveries)) {
    return { level: 'normal', reason: `Tỷ lệ làm lại ${pct(score)} (${sample}) xuống dưới ${tuning.risk_clear_pct}%: trở về mức bình thường.` };
  }
  return { level: current, reason: '' };
}

async function measure(env: Env, now: number, projectId?: string): Promise<Measured[]> {
  const since = new Date(now - RISK_WINDOW_DAYS * DAY_MS).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT p.id AS project_id, p.name AS project_name,
       COUNT(DISTINCT CASE WHEN d.id IS NOT NULL THEN r.id END) AS delivered,
       COUNT(DISTINCT CASE WHEN d.id IS NOT NULL AND (
         EXISTS (SELECT 1 FROM events o WHERE o.request_id = r.id AND o.kind = 'action:reopen' AND o.created_at > d.created_at)
         OR EXISTS (SELECT 1 FROM request_reviews v WHERE v.request_id = r.id AND v.verdict = 'fail' AND v.created_at >= ?1))
         THEN r.id END) AS troubled
     FROM projects p
     LEFT JOIN requests r ON r.project_id = p.id
     LEFT JOIN events d ON d.request_id = r.id AND d.kind = 'action:deliver' AND d.created_at >= ?1
     WHERE (?2 = '' OR p.id = ?2)
     GROUP BY p.id, p.name ORDER BY p.id`,
  ).bind(since, projectId ?? '').all<Measured>();
  return results.map((m) => ({ ...m, delivered: Number(m.delivered), troubled: Number(m.troubled) }));
}

/**
 * Measures the projects (one, or all), moves each level by nextLevel and records the changes. Returns the rows as they stand.
 * A request counts as delivered only when a deliver event in the window matched (`d`).
 */
export async function refreshProjectRisk(env: Env, now = Date.now(), projectId?: string): Promise<RiskRow[]> {
  const tuning = await loadTuning(env);
  const at = new Date(now).toISOString();
  const { results: stored } = await env.DB.prepare('SELECT project_id, level, since FROM project_risk').all<{ project_id: string; level: RiskLevel; since: string }>();
  const known = new Map(stored.map((s) => [s.project_id, s]));
  const rows: RiskRow[] = [];
  const writes: D1PreparedStatement[] = [];
  for (const m of await measure(env, now, projectId)) {
    const before = known.get(m.project_id);
    const current: RiskLevel = before?.level ?? 'normal';
    const { level, reason } = nextLevel(current, m.delivered, m.troubled, tuning);
    const since = !before || level !== current ? at : before.since;
    const score = m.delivered > 0 ? (m.troubled / m.delivered) * 100 : 0;
    writes.push(env.DB.prepare(
      `INSERT INTO project_risk (project_id, level, score, delivered, troubled, since, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT (project_id) DO UPDATE SET level = excluded.level, score = excluded.score, delivered = excluded.delivered,
         troubled = excluded.troubled, since = excluded.since, updated_at = excluded.updated_at`,
    ).bind(m.project_id, level, score, m.delivered, m.troubled, since, at));
    if (reason) {
      writes.push(env.DB.prepare('INSERT INTO project_risk_events (project_id, from_level, to_level, score, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(m.project_id, current, level, score, reason, at));
      console.warn(JSON.stringify({ event: 'project_risk_changed', project: m.project_id, from: current, to: level, score_pct: Math.round(score * 10) / 10 }));
    }
    rows.push({ project_id: m.project_id, project_name: m.project_name, level, score_pct: m.delivered > 0 ? Math.round(score * 10) / 10 : null, delivered: m.delivered, troubled: m.troubled, since });
  }
  if (writes.length > 0) await env.DB.batch(writes);
  return rows;
}

/** Projects at the elevated level now (as of the last refresh). */
export async function elevatedProjects(env: Env): Promise<Set<string>> {
  const { results } = await env.DB.prepare("SELECT project_id FROM project_risk WHERE level = 'elevated'").all<{ project_id: string }>();
  return new Set(results.map((r) => r.project_id));
}

/** The caps an elevated project puts on dispatch; null for a normal project. */
export async function riskCaps(env: Env, projectId: string): Promise<{ batch_size: number; session_batches: number } | null> {
  if (!(await elevatedProjects(env)).has(projectId)) return null;
  const t = await loadTuning(env);
  return { batch_size: t.risk_batch_size, session_batches: t.risk_session_batches };
}

const REPO_LINK = /https:\/\/(?:[\w-]+\.)*(?:github\.com|gitlab\.com|bitbucket\.org)\/\S*/gi;
const LIVE_URL = /https:\/\/\S{4,}/i;
const LIVE_WORD = /\b(e2e|probe)\b/i;
const NEGATION = /\b(chưa|chua|không|khong|bỏ qua|bo qua|thiếu|no|not|without|skip|skipped|never|didn't|n\/a)\b/i;
/**
 * A live check is stated by at least one sentence that names an https address (not a repository link: a PR proves a merge,
 * not a check on the running product) or "e2e"/"probe", and says nothing negative in that same sentence. A heuristic: it
 * stops an honest omission, not a determined lie; the reviewer still reads the verification.
 */
const hasLiveCheck = (text: string): boolean => text.replace(REPO_LINK, ' ').split(/[.;!?\n]+(?=\s|$)/)
  .some((sentence) => (LIVE_URL.test(sentence) || LIVE_WORD.test(sentence)) && !NEGATION.test(sentence));
const MIN_VERIFICATION = 40;

/**
 * Why a delivery of an elevated project is refused: its verification names no live check. '' when it may be delivered
 * (normal project, or the check is there). The refusal says how to fix it.
 */
export async function riskDeliverGap(env: Env, requestId: number, args: Record<string, unknown>, now = Date.now()): Promise<string> {
  const row = await env.DB.prepare('SELECT project_id FROM requests WHERE id = ?').bind(requestId).first<{ project_id: string }>();
  if (!row) return '';
  const [level] = (await refreshProjectRisk(env, now, row.project_id)).map((r) => r.level);
  if (level !== 'elevated') return '';
  const verification = String(args.verification ?? '').trim();
  if (verification.length >= MIN_VERIFICATION && hasLiveCheck(verification)) return '';
  return `Dự án ${row.project_id} đang ở mức rủi ro chất lượng cao (tỷ lệ làm lại 14 ngày vượt ngưỡng): deliver cần kiểm tra trên sản phẩm đang chạy. ` +
    'Chạy e2e hoặc probe trên bản đã deploy, rồi ghi vào verification, từng tiêu chí: địa chỉ đã gọi (https://...) hoặc từ "e2e"/"probe", và điều đã thấy (ít nhất 40 ký tự).';
}

/** The MCP read tool: scores, levels, effects and recent level changes. */
export async function projectRiskReport(env: Env, input: { project_id?: string }, now = Date.now()): Promise<Record<string, unknown>> {
  const tuning = await loadTuning(env);
  const projectId = String(input.project_id ?? '').trim() || undefined;
  const rows = await refreshProjectRisk(env, now, projectId);
  const { results: events } = await env.DB.prepare(
    `SELECT project_id, from_level, to_level, score, reason, created_at FROM project_risk_events
      WHERE (?1 = '' OR project_id = ?1) ORDER BY id DESC LIMIT 20`,
  ).bind(projectId ?? '').all();
  return {
    window_days: RISK_WINDOW_DAYS,
    threshold_pct: tuning.risk_threshold_pct, clear_pct: tuning.risk_clear_pct, min_deliveries: tuning.risk_min_deliveries,
    effects_when_elevated: {
      reviewer: 'opus', live_check_before_deliver: true, batch_size: tuning.risk_batch_size, session_batches: tuning.risk_session_batches,
    },
    projects: rows.sort((a, b) => (b.score_pct ?? -1) - (a.score_pct ?? -1)),
    recent_changes: events,
  };
}
