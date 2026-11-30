import type { Actor, Env } from '../env';
import type { OpsClient } from '../ai/opsAgent';
import { requestCode } from '../shared';
import { acceptanceBlockers, type Blocker } from './acceptBlockers';
import { runAcceptCheck } from './acceptCheck';
import { currentCheck } from './acceptGate';
import { waiverNote } from './acceptWaiverStore';
import { runChecks, UI_SWEEP_RERUN_MS } from './acceptanceRunner';
import { runProxyWatch } from './proxyWatch';
import { runSelfAccept } from './selfAccept';
import { eventStmt, type Ctx } from './context';
import { getSetting, setSetting } from './settings';
import { act } from './workflow';

/**
 * Cron sweep of delivered requests (RT-1473, ADR 0156): for each one it runs the stored acceptance checks and the AI
 * acceptance check (when the delivery has none yet), then accepts it when every line is met or waived by the owner, else
 * records exactly what is missing. Settings (no hardcoded policy): acceptance_sweep ("off" stops it; on by default),
 * acceptance_sweep_limit (requests per round, default 5, at most 20). Idempotent: a blocker event is logged only when the
 * reasons change, the AI check is never re-run for a delivery that already has one, a round resumes after the last id.
 * RT-1521 (ADR 0161): a delivery still blocked goes to the hub's self-accept (selfAccept.ts), which accepts what the hub
 * can check or asks the owner one tap.
 */

export const SWEEP_KEY = 'acceptance_sweep';
export const SWEEP_LIMIT_KEY = 'acceptance_sweep_limit';
const CURSOR_KEY = 'acceptance_sweep_cursor';
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const RUNNING_MS = 15 * 60_000;
export const SWEEP_ACCEPT_EVENT = 'acceptance_sweep_accepted';
export const SWEEP_BLOCKED_EVENT = 'acceptance_sweep_blocked';

const RULE: Actor = { kind: 'owner', id: 'system:acceptance-sweep', name: 'Hệ thống (quét nghiệm thu)', source: 'web' };

export interface SweepRun {
  skipped: '' | 'off'; considered: number; accepted: number; blocked: number; checked: number; failed: number;
  /** RT-1521: accepted by the hub's self-accept (counted in accepted too), and one-tap questions put to the owner. */
  self_accepted: number; asked: number;
  /** RT-1598: deliveries sent to the filing partner, and accepted ones the post-release watch reopened. */
  to_partner: number; watch_reopened: number;
}
export interface SweepDeps { client?: OpsClient | null; fetchImpl?: typeof fetch }

const reasons = (blockers: Blocker[]): string =>
  blockers.map((b) => `${b.detail}${b.kind === 'gate_line' || b.kind === 'partner_check' ? (b.waivable ? ' [cần chủ miễn trừ hoặc bằng chứng]' : ' [không miễn trừ được: luật/tiền/dữ liệu khách]') : ''}`).join(' | ');

export async function runAcceptanceSweep(env: Env, now: number, deps: SweepDeps = {}): Promise<SweepRun> {
  const run: SweepRun = { skipped: '', considered: 0, accepted: 0, blocked: 0, checked: 0, failed: 0, self_accepted: 0, asked: 0, to_partner: 0, watch_reopened: 0 };
  if (env.ACCEPT_SWEEP_OFF === '1' || (await getSetting(env, SWEEP_KEY)).trim().toLowerCase() === 'off') return { ...run, skipped: 'off' };
  const asked = Number.parseInt(await getSetting(env, SWEEP_LIMIT_KEY), 10);
  const limit = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_LIMIT) : DEFAULT_LIMIT;
  const cursor = Number.parseInt(await getSetting(env, CURSOR_KEY), 10) || 0;
  const { results } = await env.DB.prepare(
    "SELECT r.* FROM requests r WHERE r.status = 'delivered' AND r.delivered_at IS NOT NULL ORDER BY (r.id <= ?), r.id LIMIT ?",
  ).bind(cursor, limit).all<Record<string, unknown>>();
  const pending: Promise<unknown>[] = [];
  const ctx: Ctx = { env, actor: RULE, defer: (work) => { pending.push(work); } };
  const at = new Date(now).toISOString();
  for (const row of results) {
    const id = row.id as number;
    run.considered += 1;
    try {
      await runChecks(ctx, id, 'manual', { uiMinAgeMs: UI_SWEEP_RERUN_MS, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
      const existing = await currentCheck(env, id);
      const running = await env.DB.prepare("SELECT 1 AS x FROM accept_checks WHERE request_id = ? AND state = 'running' AND created_at >= ? LIMIT 1")
        .bind(id, new Date(now - RUNNING_MS).toISOString()).first();
      if (existing.state === 'none' && !running && deps.client) {
        const checked = await runAcceptCheck(env, now, deps.client, { requestId: id });
        if (!checked.skipped) run.checked += 1;
      }
      const fresh = (await env.DB.prepare("SELECT r.* FROM requests r WHERE r.id = ? AND r.status = 'delivered'").bind(id).first<Record<string, unknown>>());
      if (!fresh) continue; // the check itself closed or moved it
      let blockers = await acceptanceBlockers(env, fresh);
      if (blockers.length === 0) {
        const waived = await waiverNote(env, id);
        const note = 'Tự nghiệm thu (quét nghiệm thu, RT-1473): mọi dòng kiểm AI đạt hoặc đã được chủ dự án miễn trừ, kiểm tra đã lưu không còn dòng lỗi.' +
          (waived ? `\n\n${waived}` : '') + '\nNếu chưa đạt, bấm "Mở lại để bổ sung" và ghi rõ điểm chưa đạt.';
        await act(ctx, id, 'accept', { note });
        await eventStmt(ctx, id, SWEEP_ACCEPT_EVENT, waived ? 'Đóng với dòng miễn trừ của chủ.' : 'Đóng: mọi dòng đạt.', at).run();
        run.accepted += 1;
        continue;
      }
      const self = await runSelfAccept(ctx, fresh, blockers, now, { client: deps.client ?? null });
      if (self === 'accepted') { run.accepted += 1; run.self_accepted += 1; continue; }
      if (self === 'evidence') { run.checked += 1; continue; } // the re-run AI check decides; the next round reads it
      if (self === 'asked' || self === 'to_partner') {
        if (self === 'asked') run.asked += 1; else run.to_partner += 1;
        const asked = await env.DB.prepare("SELECT r.* FROM requests r WHERE r.id = ? AND r.status = 'delivered'").bind(id).first<Record<string, unknown>>();
        if (asked) blockers = await acceptanceBlockers(env, asked);
      }
      run.blocked += 1;
      const detail = `Còn chờ ${blockers.length} mục: ${reasons(blockers)}`.slice(0, 1000);
      const last = await env.DB.prepare('SELECT detail FROM events WHERE request_id = ? AND kind = ? AND created_at >= ? ORDER BY id DESC LIMIT 1')
        .bind(id, SWEEP_BLOCKED_EVENT, String(fresh.delivered_at)).first<{ detail: string }>();
      if (last?.detail !== detail) await eventStmt(ctx, id, SWEEP_BLOCKED_EVENT, detail, at).run();
    } catch (error) {
      run.failed += 1;
      console.error(JSON.stringify({ event: 'acceptance_sweep_failed', request: requestCode(id), error: String(error) }));
    }
  }
  if (results.length > 0) await setSetting(env, CURSOR_KEY, String(results[results.length - 1]!.id), at);
  try {
    run.watch_reopened = (await runProxyWatch(env, now)).reopened; // RT-1598: watches behind threshold acceptances
  } catch (error) {
    run.failed += 1;
    console.error(JSON.stringify({ event: 'self_accept_watch_scan_failed', error: String(error) }));
  }
  await Promise.allSettled(pending);
  console.info(JSON.stringify({ event: 'acceptance_sweep', ...run }));
  return run;
}
