import type { Env } from '../env';
import { requestCode } from '../shared';
import type { Ctx } from './context';
import { pushOwnersMessage } from './webPush';
import { answerLinkFor } from './ownerAnswerLink';

/**
 * What the owner is told (RT-0866, ADR 0117). Every alert follows a playbook: the AI acts on it by the runbook, and the
 * owner hears only what they need: how it is being handled, what they must do, and that it is done. Each message is a
 * read-once toast on the web; owner and high tiers also push the phone, and high also rings a short sound.
 *
 * Tiers:
 * - silent: the AI settles it alone with no effect on anyone. No row, no toast, no push.
 * - info: worth knowing, nothing to do (a done notice, a high-impact problem the AI is handling). Toast only.
 * - owner: the owner must decide or answer. Toast + phone push.
 * - high: high risk or urgent. Toast + phone push + sound, kept on screen until dismissed.
 */
export type AlertTier = 'silent' | 'info' | 'owner' | 'high';
export type AlertPhase = 'handling' | 'action' | 'done';

export interface Playbook {
  tier: AlertTier;
  phase: Exclude<AlertPhase, 'done'>;
  /** Section of docs/OWNER_ALERTS.md the AI follows. */
  runbook: string;
  /** For 'handling': what the AI does. For 'action': what the owner is asked to do. Shown under the title. */
  says: string;
}

const RUNBOOK = 'docs/OWNER_ALERTS.md';

export const PLAYBOOKS = {
  // A partner or the team needs the owner's answer on a request.
  owner_action: { tier: 'owner', phase: 'action', runbook: `${RUNBOOK}#owner_action`, says: 'Mở yêu cầu và trả lời. AI tiếp tục ngay khi anh trả lời.' },
  // Same, on urgent work: costs time for a customer while it waits.
  owner_action_urgent: { tier: 'high', phase: 'action', runbook: `${RUNBOOK}#owner_action`, says: 'Việc khẩn đang chờ anh. Mở yêu cầu và trả lời.' },
  // A decision card (RT-0864) outside the hub's autonomy.
  decision: { tier: 'owner', phase: 'action', runbook: `${RUNBOOK}#decision`, says: 'Chọn một phương án trên thẻ quyết định (web hoặc Discord). AI làm tiếp theo lựa chọn.' },
  decision_urgent: { tier: 'high', phase: 'action', runbook: `${RUNBOOK}#decision`, says: 'Việc khẩn chờ quyết định. Chọn một phương án trên thẻ quyết định.' },
  // A critical product alert opened an incident: the AI investigates and fixes by the incident playbook.
  incident_critical: { tier: 'high', phase: 'handling', runbook: `${RUNBOOK}#incident`, says: 'AI đang xử lý theo playbook sự cố: thu bằng chứng, báo tiến độ, sửa và kiểm trên bản chạy thật. Anh chưa cần làm gì.' },
  // A warning-level alert: the AI handles it; nobody is affected enough to tell.
  incident_warning: { tier: 'silent', phase: 'handling', runbook: `${RUNBOOK}#incident`, says: '' },
  // Cron owner notices (ops.ts): what needs the owner, by job.
  hub_watcher: { tier: 'high', phase: 'handling', runbook: `${RUNBOOK}#hub_watcher`, says: 'Máy làm việc im lặng. Hub đã chuyển việc sang cloud. Nếu máy không tự lên lại, kiểm tra nguồn và mạng của máy.' },
  hub_no_intake: { tier: 'high', phase: 'handling', runbook: `${RUNBOOK}#hub_no_intake`, says: 'Cloud đang tắt nhận việc và không watcher iMac nào chạy. AI mở lại watcher hoặc bật lại cloud; chỉ việc "Gỡ chặn" được đánh thức qua cloud trong lúc này.' },
  // RT-1437: due work nobody takes while cloud is off, an incident nobody starts, a machine holding work it does not do.
  hub_late_work: { tier: 'high', phase: 'action', runbook: `${RUNBOOK}#hub_late_work`, says: 'Có việc trễ không ai làm. Hub đã nhả giữ của máy im lặng. Kiểm tra watcher iMac (giới hạn 5 giờ của tài khoản) hoặc bật lại cloud.' },
  // RT-1182: the Kiro (key 3) credit forecast leaves more than the threshold unused at its reset (daily report).
  hub_kiro_credit: { tier: 'owner', phase: 'handling', runbook: `${RUNBOOK}#hub_kiro_credit`, says: 'Credit Kiro tháng này dự báo dư quá ngưỡng. AI chuyển thêm việc nền sang khoá 3 khi golden set đạt; anh chưa cần làm gì.' },
  hub_slo: { tier: 'high', phase: 'handling', runbook: `${RUNBOOK}#hub_slo`, says: 'Hub đang tiêu ngân sách lỗi nhanh. AI điều tra và sửa theo playbook SLO.' },
  hub_vault: { tier: 'high', phase: 'action', runbook: `${RUNBOOK}#hub_vault`, says: 'Xoay vòng bí mật Vault không tự xong. Mở Vault và cấp lại secret id cho vai trò được nêu.' },
  hub_call: { tier: 'owner', phase: 'action', runbook: `${RUNBOOK}#hub_call`, says: 'Hub cần anh xử lý việc được nêu.' },
  hub_info: { tier: 'silent', phase: 'handling', runbook: `${RUNBOOK}#hub_call`, says: '' },
  // A hub event the owner should see once but need not act on (goal stopped, weekly report sent); no request behind it.
  hub_notice: { tier: 'info', phase: 'handling', runbook: `${RUNBOOK}#hub_notice`, says: '' },
} as const satisfies Record<string, Playbook>;

export type PlaybookKey = keyof typeof PLAYBOOKS;

export interface RaiseInput {
  playbook: PlaybookKey;
  title: string;
  /** Extra line after what the playbook says (the request's headline, the job's message). */
  detail?: string;
  requestId?: number;
  /** One open row per cause: a second raise with the same key is skipped while the first is unsettled. */
  dedupe?: string;
}

export interface OwnerAlert {
  id: number; request_id: number; playbook: string; tier: AlertTier; phase: AlertPhase;
  title: string; body: string; runbook: string; created_at: string;
}

const nowIso = (now: number): string => new Date(now).toISOString();
const RECENT_MS = 7 * 86_400_000;
const LIST_LIMIT = 10;

/** The tier and phase of a playbook; exported for tests and docs. */
export const classify = (key: PlaybookKey): Playbook => PLAYBOOKS[key];

/**
 * Raises one alert by its playbook. Silent playbooks write nothing. An unsettled row with the same dedupe key keeps the
 * owner from hearing the same cause twice. Never throws: an alert must not fail the work that raised it.
 */
export async function raiseOwnerAlert(env: Env, input: RaiseInput, now = Date.now()): Promise<number | null> {
  const book = PLAYBOOKS[input.playbook];
  if (book.tier === 'silent') return null;
  try {
    const dedupe = input.dedupe ?? '';
    if (dedupe) {
      const open = await env.DB.prepare("SELECT id FROM owner_alerts WHERE dedupe = ? AND settled_at = '' AND phase <> 'done'").bind(dedupe).first<{ id: number }>();
      if (open) return null;
    }
    const body = [book.says, input.detail?.trim()].filter(Boolean).join('\n').slice(0, 600);
    const row = await env.DB.prepare(
      `INSERT INTO owner_alerts (request_id, playbook, tier, phase, title, body, runbook, dedupe, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ).bind(input.requestId ?? 0, input.playbook, book.tier, book.phase, input.title.slice(0, 200), body, book.runbook, dedupe, nowIso(now)).first<{ id: number }>();
    if (book.tier === 'owner' || book.tier === 'high') {
      await pushOwnersMessage(env, {
        title: input.title.slice(0, 120),
        body: body.slice(0, 240),
        url: await alertUrlOf(env, input, now),
        tag: dedupe ? `rt-alert-${dedupe}` : `rt-alert-${row?.id ?? 0}`,
        high: book.tier === 'high',
      });
    }
    console.info(JSON.stringify({ event: 'owner_alert', playbook: input.playbook, tier: book.tier, id: row?.id ?? 0 }));
    return row?.id ?? null;
  } catch (error) {
    console.error(JSON.stringify({ event: 'owner_alert_failed', playbook: input.playbook, error: String(error) }));
    return null;
  }
}

/**
 * Where tapping the push opens. A decision push opens its one-tap answer page (F3, RT-1537) while setting
 * orca_f3_enabled is on and the request has an open ask; any other alert, or no link, opens the request page.
 */
export async function alertUrlOf(env: Env, input: RaiseInput, now = Date.now()): Promise<string> {
  if (!input.requestId) return '/';
  if (input.playbook === 'decision' || input.playbook === 'decision_urgent') {
    const link = await answerLinkFor(env, input.requestId, now);
    if (link) return link;
  }
  return `/r/${input.requestId}`;
}

/** The owner acted on a request: the toasts asking them to act there are finished, with no done notice (they did it). */
export async function settleOwnerActions(env: Env, requestId: number, now = Date.now()): Promise<void> {
  try {
    await env.DB.prepare("UPDATE owner_alerts SET settled_at = ? WHERE request_id = ? AND phase = 'action' AND settled_at = ''")
      .bind(nowIso(now), requestId).run();
  } catch (error) {
    console.error(JSON.stringify({ event: 'owner_alert_settle_failed', requestId, error: String(error) }));
  }
}

/** One cause is finished (a decision answered or closed): its open toast is withdrawn. */
export async function settleOwnerAlert(env: Env, dedupe: string, now = Date.now()): Promise<void> {
  try {
    await env.DB.prepare("UPDATE owner_alerts SET settled_at = ? WHERE dedupe = ? AND settled_at = '' AND phase <> 'done'").bind(nowIso(now), dedupe).run();
  } catch (error) {
    console.error(JSON.stringify({ event: 'owner_alert_settle_failed', dedupe, error: String(error) }));
  }
}

/**
 * A cause the owner was told about is over: its open row is settled and one read-once "done" toast says so. With no
 * open row (the owner was never told) nothing is shown. Returns whether a done toast was written.
 */
export async function finishOwnerAlert(env: Env, dedupe: string, detail: string, now = Date.now()): Promise<boolean> {
  try {
    const open = await env.DB.prepare("SELECT id, request_id, title, runbook FROM owner_alerts WHERE dedupe = ? AND settled_at = '' AND phase <> 'done' ORDER BY id DESC")
      .bind(dedupe).first<{ id: number; request_id: number; title: string; runbook: string }>();
    if (!open) return false;
    const at = nowIso(now);
    await env.DB.batch([
      env.DB.prepare("UPDATE owner_alerts SET settled_at = ? WHERE dedupe = ? AND settled_at = '' AND phase <> 'done'").bind(at, dedupe),
      env.DB.prepare(
        `INSERT INTO owner_alerts (request_id, playbook, tier, phase, title, body, runbook, dedupe, created_at, settled_at)
         VALUES (?, 'done', 'info', 'done', ?, ?, ?, ?, ?, ?)`,
      ).bind(open.request_id, `Đã xong: ${open.title}`.slice(0, 200), detail.slice(0, 600), open.runbook, dedupe, at, at),
    ]);
    return true;
  } catch (error) {
    console.error(JSON.stringify({ event: 'owner_alert_finish_failed', dedupe, error: String(error) }));
    return false;
  }
}

const FINISHED ="('delivered', 'accepted', 'rejected', 'cancelled')";

/**
 * Cron pass: a request behind an open alert that is finished settles it. A finished 'handling' alert leaves one
 * read-once "done" toast; a finished 'action' alert just disappears. Returns how many were settled.
 */
export async function settleFinishedAlerts(env: Env, now = Date.now()): Promise<number> {
  const open = await env.DB.prepare(
    `SELECT a.id, a.request_id, a.phase, a.title, a.dedupe, a.runbook FROM owner_alerts a JOIN requests r ON r.id = a.request_id
     WHERE a.settled_at = '' AND a.phase <> 'done' AND r.status IN ${FINISHED} LIMIT 100`,
  ).all<{ id: number; request_id: number; phase: AlertPhase; title: string; dedupe: string; runbook: string }>();
  const at = nowIso(now);
  for (const row of open.results) {
    await env.DB.prepare('UPDATE owner_alerts SET settled_at = ? WHERE id = ?').bind(at, row.id).run();
    if (row.phase !== 'handling') continue;
    await env.DB.prepare(
      `INSERT INTO owner_alerts (request_id, playbook, tier, phase, title, body, runbook, dedupe, created_at, settled_at)
       VALUES (?, 'done', 'info', 'done', ?, ?, ?, ?, ?, ?)`,
    ).bind(row.request_id, `Đã xong: ${row.title}`.slice(0, 200), `${requestCode(row.request_id)} đã xử lý xong. Không cần anh làm gì.`, row.runbook, row.dedupe, at, at).run();
  }
  return open.results.length;
}

/**
 * A row still worth showing (RT-1311): a done note, or an unsettled row whose request is not finished. The request
 * state is read now, so a notice vanishes the moment its matter is handled, without waiting for the cron settle pass.
 */
const STILL_OPEN = `(a.phase = 'done' OR (a.settled_at = '' AND NOT EXISTS
  (SELECT 1 FROM requests q WHERE q.id = a.request_id AND q.status IN ${FINISHED})))`;

/** The toasts this owner has not seen: last 7 days, newest first; a handled (settled or finished) handling/action row is not shown. */
export async function unseenAlerts(ctx: Ctx, now = Date.now()): Promise<OwnerAlert[]> {
  if (ctx.actor.kind !== 'owner') return [];
  const rows = await ctx.env.DB.prepare(
    `SELECT a.id, a.request_id, a.playbook, a.tier, a.phase, a.title, a.body, a.runbook, a.created_at FROM owner_alerts a
     WHERE a.created_at >= ? AND ${STILL_OPEN}
       AND NOT EXISTS (SELECT 1 FROM owner_alert_reads r WHERE r.alert_id = a.id AND r.user_email = ?)
     ORDER BY a.id DESC LIMIT ?`,
  ).bind(nowIso(now - RECENT_MS), ctx.actor.id.toLowerCase(), LIST_LIMIT).all<OwnerAlert>();
  return rows.results;
}

/**
 * Ids of the action/handling alerts that are still open (seen or not): the web drops a sticky toast that is no longer
 * in this list, so a condition that cleared on its own (watcher back online, request answered) leaves the screen.
 */
export async function openAlertIds(ctx: Ctx, now = Date.now()): Promise<number[]> {
  if (ctx.actor.kind !== 'owner') return [];
  const rows = await ctx.env.DB.prepare(
    `SELECT a.id FROM owner_alerts a WHERE a.created_at >= ? AND a.phase <> 'done' AND ${STILL_OPEN} ORDER BY a.id DESC LIMIT 100`,
  ).bind(nowIso(now - RECENT_MS)).all<{ id: number }>();
  return rows.results.map((row) => row.id);
}

/** Marks toasts as seen by this owner: they never show again for them. */
export async function markAlertsSeen(ctx: Ctx, ids: unknown, now = Date.now()): Promise<{ seen: number }> {
  if (ctx.actor.kind !== 'owner') return { seen: 0 };
  const list = Array.isArray(ids) ? ids.filter((id): id is number => Number.isInteger(id) && id > 0).slice(0, 50) : [];
  for (const id of list) {
    await ctx.env.DB.prepare('INSERT OR IGNORE INTO owner_alert_reads (alert_id, user_email, seen_at) VALUES (?, ?, ?)')
      .bind(id, ctx.actor.id.toLowerCase(), nowIso(now)).run();
  }
  return { seen: list.length };
}
