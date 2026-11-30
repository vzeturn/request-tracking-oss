import type { Env } from '../env';
import { fileProposal } from './aiLoop';
import { autonomyPause } from './autonomyPause';
import { freshness, gradeMap, latestMap, type StoredMap } from './projectMap';
import { getSetting, setSetting } from './settings';

/**
 * Weekly project self-assessment (RT-1166). For every ACTIVE project that has a repository (a stopped project is skipped by
 * the same flag), the hub scores how well it understands the project on 100 points, stores the score, and files cheap
 * upgrade requests for what is missing: a refresh of the project map when it is missing or stale, otherwise one request for
 * the weakest dimension. No model call runs here; the work is done by project sessions on the filed requests.
 *
 * Bounds: one assessment per ISO week (setting slot), at most MAX_FILED self-assessment requests open at once (weakest
 * projects first; the rest wait for the next cron run and the week stays open until all are filed), never a second request
 * while one of the same kind is open for the project (title prefix + the proposal duplicate check), and none under the
 * autonomy pause or the `self_assess_paused` setting.
 */

export const SLOT_KEY = 'self_assess_slot';
export const PAUSED_KEY = 'self_assess_paused';
/** Ceiling of self-assessment requests open at once across all projects (a batch flows on as sessions deliver). */
export const MAX_FILED = 8;
/** Below this the project gets an upgrade request. */
export const TARGET_SCORE = 90;
export const REFRESH_PREFIX = 'Làm mới bản đồ dự án';
export const IMPROVE_PREFIX = 'Nâng điểm tự đánh giá';
const DAY = 24 * 3600_000;

export interface ScoreParts { freshness: number; coverage: number; links: number; sensitive: number; handover: number }
export interface ProjectScore { project_id: string; score: number; parts: ScoreParts; stale: string; has_map: boolean }

export const DIMENSIONS: Record<keyof ScoreParts, { max: number; label: string; fix: string }> = {
  freshness: { max: 30, label: 'Độ mới của bản đồ', fix: 'cập nhật bản đồ từ mã nguồn mới nhất (update_project_map) và bảo đảm HEAD khớp' },
  coverage: { max: 40, label: 'Độ phủ (chấm bộ câu hỏi chuẩn)', fix: 'bổ sung module/bảng/API còn thiếu và bộ câu hỏi chuẩn (>= 10 câu, đáp án có trong mã) để độ phủ >= 90%' },
  links: { max: 15, label: 'Liên kết liên dự án', fix: 'ghi đủ liên kết hai chiều với dự án khác (kênh, dữ liệu, bên gọi/bên được gọi)' },
  sensitive: { max: 5, label: 'Vùng tiền/dữ liệu nhạy cảm', fix: 'liệt kê các vùng tiền và dữ liệu nhạy cảm cùng lý do' },
  handover: { max: 10, label: 'Handover sau mỗi yêu cầu đã giao', fix: 'chạy handover_project/update_project_knowledge sau mỗi yêu cầu giao xong' },
};

export interface ScoreInput {
  map: StoredMap | null; snapshot: string; headSha: string; summaryAt: string | null; lastAcceptAt: string | null; linkedBack: number; now: number;
}

/** Pure scoring on 100 points: freshness 30, coverage 40, links 15, sensitive areas 5, handover discipline 10. */
export function scoreProject(projectId: string, input: ScoreInput): ProjectScore {
  const { map } = input;
  const fresh = freshness(map, input.headSha, input.now);
  const age = fresh.age_days;
  const freshnessPts = !map || age === null ? 0 : fresh.state === 'stale' ? (age <= 14 ? 10 : 0) : age <= 3 ? 30 : 20;
  const cover = map ? gradeMap(map.map, input.snapshot).percent : 0;
  const withVia = map ? map.map.links.filter((l) => l.via && l.data).length : 0;
  const linksPts = !map || withVia === 0 ? 0 : input.linkedBack > 0 || map.map.links.length === 1 ? 15 : 10;
  const sensitivePts = map && map.map.sensitive.length > 0 ? 5 : 0;
  const accept = input.lastAcceptAt ? Date.parse(input.lastAcceptAt) : 0;
  const summary = input.summaryAt ? Date.parse(input.summaryAt) : 0;
  const handoverPts = accept === 0 || summary >= accept - DAY ? 10 : 0;
  const parts: ScoreParts = { freshness: freshnessPts, coverage: Math.round((cover / 100) * 40), links: linksPts, sensitive: sensitivePts, handover: handoverPts };
  const score = parts.freshness + parts.coverage + parts.links + parts.sensitive + parts.handover;
  return { project_id: projectId, score, parts, stale: fresh.state === 'fresh' ? '' : fresh.reason, has_map: map !== null };
}

/** The dimension that loses the most points (ties: the first in the table order). */
export function weakest(parts: ScoreParts): keyof ScoreParts {
  const keys = Object.keys(DIMENSIONS) as (keyof ScoreParts)[];
  return keys.reduce((worst, key) => (DIMENSIONS[key].max - parts[key] > DIMENSIONS[worst].max - parts[worst] ? key : worst), keys[0]!);
}

/** ISO week label such as 2026-W48 (UTC). */
export function isoWeek(now: number): string {
  const d = new Date(now);
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / DAY + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

interface ProjectRow { id: string; name: string; summary_at: string | null; commit_sha: string; snapshot: string; last_accept: string | null }

async function loadProjects(env: Env): Promise<ProjectRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.name, k.summary_updated_at AS summary_at, COALESCE(k.commit_sha, '') AS commit_sha, COALESCE(k.snapshot, '') AS snapshot,
       (SELECT MAX(e.created_at) FROM events e JOIN requests r ON r.id = e.request_id WHERE r.project_id = p.id AND e.kind = 'action:accept') AS last_accept
     FROM projects p LEFT JOIN project_knowledge k ON k.project_id = p.id
     WHERE p.active = 1 AND TRIM(p.github) <> '' ORDER BY p.id`,
  ).all<ProjectRow>();
  return results;
}

async function openRequest(env: Env, projectId: string, prefix: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT id FROM requests WHERE project_id = ? AND title LIKE ? AND status NOT IN ('accepted', 'rejected', 'cancelled') LIMIT 1",
  ).bind(projectId, `${prefix}%`).first<number>('id');
  return row !== null;
}

const FOOT = '_Yêu cầu tự đánh giá định kỳ của hub (RT-1166): đã duyệt, chi phí AI thấp; tạm dừng bằng setting self_assess_paused = 1._';

async function fileFor(env: Env, s: ProjectScore, name: string): Promise<{ kind: string; id: number | null } | null> {
  const refresh = !s.has_map || s.stale !== '';
  const prefix = refresh ? REFRESH_PREFIX : IMPROVE_PREFIX;
  if (await openRequest(env, s.project_id, prefix)) return null;
  const dim = weakest(s.parts);
  const table = (Object.keys(DIMENSIONS) as (keyof ScoreParts)[]).map((k) => `- ${DIMENSIONS[k].label}: ${s.parts[k]}/${DIMENSIONS[k].max}`).join('\n');
  const title = refresh ? `${REFRESH_PREFIX}: ${s.project_id}` : `${IMPROVE_PREFIX}: ${s.project_id} (${DIMENSIONS[dim].label})`;
  const filed = await fileProposal(env, {
    project_id: s.project_id,
    title,
    description: [
      `Hub chấm mức hiểu dự án ${name}: ${s.score}/100 (mục tiêu >= ${TARGET_SCORE}).`, table,
      refresh
        ? `Lý do: ${s.stale || 'chưa có bản đồ dự án'}. Đọc mã nguồn và handover, rồi ghi bản đồ có cấu trúc bằng update_project_map: modules (tên, đường dẫn, mục đích), tables (tên, DB), apis, mcp, hosts (Fly app/Worker/DB), keys (CHỈ tên khoá), links hai chiều với dự án khác (kênh, dữ liệu, bên gọi/bên được gọi), sensitive (tiền/dữ liệu nhạy cảm) và questions (>= 10 câu chuẩn: vị trí tính năng, bảng liên quan, ai gọi ai; expect là các từ khoá phải có trong mã).`
        : `Mục yếu nhất: ${DIMENSIONS[dim].label}. Việc cần làm: ${DIMENSIONS[dim].fix}. Ghi lại bằng update_project_map.`,
    ].join('\n\n'),
    business_reason: 'Hub AI phải hiểu đúng và mới dự án để phân tích đúng ngay khi có yêu cầu; bản đồ cũ làm brief sai và phải làm lại.',
    acceptance_criteria: [
      '1. get_project_map cho dự án trả bản đồ phiên bản mới, tuổi < 7 ngày, độ phủ >= 90% và không có câu hỏi "unverifiable".',
      '2. Bản đồ có đủ modules, tables, apis, hosts, links (hai chiều, có via và data) và sensitive; chỉ ghi tên khoá, không ghi giá trị.',
      `3. Thêm một dòng cho dự án vào mục "Tự đánh giá từng dự án" của docs/QUALITY_SCORECARD.md trong repo hub (điểm trước/sau).`,
    ].join('\n'),
    owner_provides: '',
    priority: refresh && !s.has_map ? 'high' : 'normal',
    approveNow: true,
    roadmap: true,
    footer: FOOT,
  });
  if (filed.id === null && filed.reason !== 'duplicate') throw new Error(`self-assessment request not filed for ${s.project_id}: ${filed.reason}`);
  return { kind: refresh ? 'refresh' : 'improve', id: filed.id };
}

export interface AssessRun { skipped?: 'paused' | 'done_this_week'; scored: number; filed: number }

/** Cron entry: once per ISO week. */
export async function runSelfAssess(env: Env, now: number): Promise<AssessRun> {
  if ((await getSetting(env, PAUSED_KEY)) === '1' || (await autonomyPause(env)).paused) return { skipped: 'paused', scored: 0, filed: 0 };
  const at = new Date(now).toISOString();
  const week = isoWeek(now);
  if ((await getSetting(env, SLOT_KEY)) === week) return { skipped: 'done_this_week', scored: 0, filed: 0 };
  const projects = await loadProjects(env);
  const scores: { score: ProjectScore; name: string }[] = [];
  for (const p of projects) {
    const map = await latestMap(env, p.id);
    const backRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM project_maps WHERE project_id <> ? AND map LIKE ?").bind(p.id, `%"project":"${p.id}"%`).first<number>('n');
    scores.push({ name: p.name, score: scoreProject(p.id, {
      map, snapshot: p.snapshot, headSha: p.commit_sha, summaryAt: p.summary_at, lastAcceptAt: p.last_accept, linkedBack: backRow ?? 0, now,
    }) });
  }
  scores.sort((a, b) => a.score.score - b.score.score);
  const open = (await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM requests WHERE (title LIKE ? OR title LIKE ?) AND status NOT IN ('accepted', 'rejected', 'cancelled')",
  ).bind(`${REFRESH_PREFIX}%`, `${IMPROVE_PREFIX}%`).first<number>('n')) ?? 0;
  // A project already served this week (a request was filed for it) is not filed again before the next week, so a batch
  // cannot starve the projects deferred behind it.
  const { results: served } = await env.DB.prepare("SELECT project_id FROM project_scorecards WHERE week = ? AND kind = 'map' AND filed <> '[]'").bind(week).all<{ project_id: string }>();
  const servedIds = new Set(served.map((row) => row.project_id));
  let budget = Math.max(0, MAX_FILED - open);
  let filed = 0;
  let deferred = 0;
  for (const { score, name } of scores) {
    const made: string[] = [];
    if (servedIds.has(score.project_id)) continue;
    if (score.score < TARGET_SCORE || score.stale !== '') {
      if (budget <= 0) deferred += 1;
      else {
        const result = await fileFor(env, score, name);
        if (result?.id != null) { filed += 1; budget -= 1; made.push(`${result.kind}:${result.id}`); }
      }
    }
    await env.DB.prepare(
      `INSERT INTO project_scorecards (project_id, week, kind, score, parts, filed, created_at) VALUES (?, ?, 'map', ?, ?, ?, ?)
       ON CONFLICT (project_id, week, kind) DO UPDATE SET score = excluded.score, parts = excluded.parts, filed = excluded.filed`,
    ).bind(score.project_id, week, score.score, JSON.stringify(score.parts), JSON.stringify(made), at).run();
  }
  // The slot is set after the work and only when nothing was deferred: a failure or a full budget keeps the week open.
  if (deferred === 0) await setSetting(env, SLOT_KEY, week, at);
  console.info(JSON.stringify({ event: 'self_assess', week, scored: scores.length, filed, deferred, lowest: scores[0]?.score.project_id ?? null }));
  return { scored: scores.length, filed };
}
