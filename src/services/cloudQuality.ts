import type { Env } from '../env';
import { requestCode } from '../shared';
import { reviewStats } from './batches';
import { parseTestReport } from './testReport';
import { GATES, type Gate } from './workRouting';

/**
 * Self-measuring cloud sessions (RT-0476). The lead brief used to state the quality rules in prose only; here the hub
 * enforces and tunes them from what it measures:
 * - a cloud delivery must carry its real test run (no failures) and the commit or PR it shipped (cloudDeliverGap);
 * - every cloud delivery records its minutes and review rounds (recordEffort);
 * - the next batch's brief carries the project's numbers, a review policy picked from its first-round pass rate, and
 *   its most recent review failures, so a session starts from what went wrong before (projectSignals).
 */

const WINDOW_DAYS = 30;
const FINDINGS_DAYS = 60;
const MAX_FINDINGS = 5;
/** Enough reviewed requests for the pass rate to steer the policy. */
const MIN_REVIEWED = 3;
const STABLE_REVIEWED = 5;
const LOW_RATE = 0.6;
const HIGH_RATE = 0.9;

const SHIPPED = /\b[0-9a-f]{7,40}\b|\/pull\/\d+/i;
const NO_CODE = /^n\/a\b/i;
const NO_CODE_REASON = /^n\/a\s*:\s*\S.{14,}$/i;

const TESTS_HINT = 'tests = {command, passed, failed} lấy đúng từ lần chạy thật (lệnh test phần đã sửa). ' +
  'Yêu cầu không đổi mã (vận hành, dữ liệu, tài liệu ngoài repo): tests.command = "n/a: <lý do>", passed 0, failed 0.';

/** Why a cloud delivery is refused, or '' when its evidence is complete. */
export function cloudDeliverGap(args: Record<string, unknown>, gate: Gate = GATES.standard): string {
  if (!String(args.verification ?? '').trim()) {
    return 'Deliver từ cloud cần verification: nơi đã kiểm tra trên sản phẩm đang chạy và điều đã thấy, từng tiêu chí.';
  }
  if (!gate.tests) { // light work (owner 2026-11-23): the one-line verification is the whole gate; a run that was given must still be green
    try {
      const given = parseTestReport(args.tests);
      return given && given.failed > 0 ? `tests còn ${given.failed} lỗi: sửa cho xanh rồi mới deliver.` : '';
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  let tests;
  try {
    tests = parseTestReport(args.tests);
  } catch (error) {
    return `${error instanceof Error ? error.message : String(error)} ${TESTS_HINT}`;
  }
  if (!tests) return `Deliver từ cloud cần kết quả kiểm thử. ${TESTS_HINT}`;
  if (tests.failed > 0) return `tests còn ${tests.failed} lỗi: sửa cho xanh, chạy lại rồi mới deliver.`;
  if (NO_CODE.test(tests.command)) {
    return NO_CODE_REASON.test(tests.command) ? '' : 'tests.command "n/a" cần lý do cụ thể: "n/a: <vì sao không có mã để test>" (ít nhất 15 ký tự).';
  }
  if (tests.passed === 0) return `tests.passed = 0: không có test nào chạy qua phần đã sửa. ${TESTS_HINT}`;
  if (!SHIPPED.test(`${String(args.solution ?? '')} ${String(args.result ?? '')}`)) {
    return 'solution hoặc result cần mã commit (SHA) hoặc đường dẫn PR đã merge, để người sau lần ra đúng thay đổi.';
  }
  return '';
}

/** When the request's current cloud work began (the grant of its pass), read before delivering. */
export async function effortStart(env: Env, requestId: number): Promise<string | null> {
  return (await env.DB.prepare('SELECT created_at FROM cloud_passes WHERE request_id = ?').bind(requestId).first<string>('created_at')) ?? null;
}

/** Records what a delivered cloud request took. Metrics never break the delivery they measure. */
export async function recordEffort(env: Env, requestId: number, startedAt: string | null, now = Date.now()): Promise<void> {
  if (!startedAt) return;
  try {
    const minutes = Math.max(0, Math.round((now - Date.parse(startedAt)) / 60_000));
    const review = await env.DB.prepare('SELECT rounds, reviewer FROM request_reviews WHERE request_id = ? ORDER BY id DESC LIMIT 1')
      .bind(requestId).first<{ rounds: number; reviewer: string }>();
    await env.DB.prepare(
      `INSERT INTO cloud_effort (request_id, project_id, minutes, review_rounds, reviewer, delivered_at)
       SELECT id, project_id, ?, ?, ?, ? FROM requests WHERE id = ?
       ON CONFLICT (request_id) DO UPDATE SET minutes = excluded.minutes, review_rounds = excluded.review_rounds,
         reviewer = excluded.reviewer, delivered_at = excluded.delivered_at`,
    ).bind(minutes, review?.rounds ?? 0, review?.reviewer ?? '', new Date(now).toISOString(), requestId).run();
  } catch (error) {
    console.error(JSON.stringify({ event: 'cloud_effort_failed', request_id: requestId, error: String(error) }));
  }
}

export interface EffortProject { project_id: string; delivered: number; median_minutes: number | null; avg_rounds: number | null }
export interface EffortStats extends Omit<EffortProject, 'project_id'> { by_project: EffortProject[] }

const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
};

/** Cloud effort over the last `days`, overall and per project. */
export async function effortStats(env: Env, days: number, now = Date.now(), projectId?: string): Promise<EffortStats> {
  const since = new Date(now - days * 86_400_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT project_id, minutes, review_rounds FROM cloud_effort WHERE delivered_at >= ?1 AND (?2 = '' OR project_id = ?2)`,
  ).bind(since, projectId ?? '').all<{ project_id: string; minutes: number; review_rounds: number }>();
  const sum = (rows: typeof results) => {
    const reviewed = rows.filter((r) => r.review_rounds > 0);
    return {
      delivered: rows.length, median_minutes: median(rows.map((r) => r.minutes)),
      avg_rounds: reviewed.length ? Math.round((reviewed.reduce((s, r) => s + r.review_rounds, 0) / reviewed.length) * 10) / 10 : null,
    };
  };
  const projects = [...new Set(results.map((r) => r.project_id))].sort();
  return { ...sum(results), by_project: projects.map((p) => ({ project_id: p, ...sum(results.filter((r) => r.project_id === p)) })) };
}

/** The review policy a project's first-round pass rate calls for. */
export function reviewPolicy(reviewed: number, firstRound: number): string {
  if (reviewed < MIN_REVIEWED) {
    return `Not enough data (${reviewed} requests reviewed in ${WINDOW_DAYS} days): keep the review policy of step 3.`;
  }
  const rate = firstRound / reviewed;
  const pct = `${Math.round(rate * 100)}% passed the first round over ${reviewed} requests`;
  if (rate < LOW_RATE) {
    return `Project is weak (${pct}): every reviewer uses opus; cut small slices (one goal and a tight diff per implementer); ` +
      'implementers run all check commands and match each acceptance criterion before reporting done.';
  }
  if (rate >= HIGH_RATE && reviewed >= STABLE_REVIEWED) {
    return `Project is stable (${pct}): outside the risk group (money, customer data, security, migrations), fold all requests of the batch into one sonnet review pass.`;
  }
  return `Average (${pct}): keep the review policy of step 3.`;
}

const clip = (value: string, max: number): string => {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** The project section of a lead brief: its numbers, the review policy they call for, and recent review failures. */
export async function projectSignals(env: Env, projectId: string, now = Date.now()): Promise<string> {
  const reviews = (await reviewStats(env, WINDOW_DAYS, now)).by_project.find((p) => p.project_id === projectId);
  const effort = await effortStats(env, WINDOW_DAYS, now, projectId);
  const since = new Date(now - FINDINGS_DAYS * 86_400_000).toISOString();
  const { results: failures } = await env.DB.prepare(
    `SELECT rv.request_id, rv.findings FROM request_reviews rv JOIN requests r ON r.id = rv.request_id
      WHERE r.project_id = ? AND rv.verdict = 'fail' AND rv.findings <> '' AND rv.created_at >= ?
      ORDER BY rv.id DESC LIMIT ?`,
  ).bind(projectId, since, MAX_FINDINGS).all<{ request_id: number; findings: string }>();
  const lines = ['Project metrics (measured by the hub, RT-0476):', `- Review: ${reviewPolicy(reviews?.reviewed ?? 0, reviews?.first_round ?? 0)}`];
  if (effort.median_minutes !== null) {
    lines.push(`- Effort: median ${effort.median_minutes} min/request over ${effort.delivered} cloud requests in the last ${WINDOW_DAYS} days. ` +
      'A request that has taken twice this: stop and rethink (split it, change approach, or save_handoff + set_waiting stating the blocker).');
  }
  if (failures.length > 0) {
    lines.push('- Recent review failures of this project (avoid them from the start; tell implementer and reviewer to check these points):');
    for (const f of failures) lines.push(`  - ${requestCode(f.request_id)}: ${clip(f.findings, 240)}`);
  }
  return lines.join('\n');
}
