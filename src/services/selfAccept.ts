import type { Actor, Env } from '../env';
import type { OpsClient } from '../ai/opsAgent';
import type { AutoEvidenceItem } from '../shared';
import type { Blocker } from './acceptBlockers';
import { runAcceptCheck } from './acceptCheck';
import { currentCheck, type CurrentCheck } from './acceptGate';
import { readVerdict, reviewRows } from './acceptReview';
import { waiveAcceptance } from './acceptWaiver';
import { waiverNote } from './acceptWaiverStore';
import { AUTO_EVIDENCE_EVENT, collectEvidence, EVIDENCE_LABEL, evidenceSummary } from './autoEvidence';
import { READ_ACTOR, READ_DONE, READ_TOOL_LOG } from './acceptProjectRead';
import { hardOwnerText, ownerOnlyText, readThresholds, type DeviceLines, type RealData } from './autonomyThresholds';
import { eventStmt, type Ctx } from './context';
import { notify } from './notify';
import { isOwnerMode } from './ownerMode';
import { startProxyWatch } from './proxyWatch';
import { parseOptions } from './requests';
import { partnerText, planSelfAccept, questionText, SELF_ACCEPT_OPTIONS, type PlanLine, type RealEvidence, type SelfAcceptPlan } from './selfAcceptPlan';
import { getSetting } from './settings';
import { act, addComment } from './workflow';

/**
 * RT-1521 (ADR 0161): the AI hub accepts by itself what it can check, so the owner no longer accepts by hand. Called by
 * the acceptance sweep for a delivered request that still has blockers:
 *  1. gathers the delivery's evidence; when it is complete and came after the current AI check, posts it as a comment
 *     and runs the AI check again, once per delivery;
 *  2. while owner mode runs, waives the lines the plan may take (team evidence gaps, never law/money/customer data,
 *     never on site) and accepts, each waiver with its reason;
 *  3. otherwise asks the owner once per delivery a one-tap question listing exactly what needs a person.
 * Never on owner_hold. Setting `self_accept` = "off" switches it off.
 * RT-1598 (ADR 0167): under the owner's thresholds (hub_autonomy_thresholds, owner mode on) it also accepts device,
 * owner-only and third-party lines with the evidence at hand plus a post-release watch (proxyWatch.ts), sends lines only
 * the filing partner can give to that partner (waiting_on partner), and re-plans a question of its own asked before.
 * RT-1624 (ADR 0172): a real-data line (real folio, customer data, a customer's refund) is taken the same way once the hub
 * holds its own ground for it on this delivery (realEvidence); law, cards, identity papers and secrets never are.
 */
export const SELF_ACCEPT_KEY = 'self_accept';
export const SELF_ACCEPTED_EVENT = 'self_accept_accepted';
export const SELF_ASKED_EVENT = 'self_accept_asked';
export const SELF_EVIDENCE_EVENT = 'self_accept_evidence';
export const SELF_TO_PARTNER_EVENT = 'self_accept_to_partner';
/** Who waives, accepts and asks: a system actor, so its waivers stand only on owner mode (never as the owner in person). */
const ACTOR: Actor = { kind: 'owner', id: 'system:self-accept', name: 'AI hub (tự nghiệm thu)', source: 'web' };

export type SelfAcceptOutcome = 'off' | 'skip' | 'wait' | 'evidence' | 'accepted' | 'asked' | 'to_partner';
export interface SelfAcceptDeps { client?: OpsClient | null }

type Row = Record<string, unknown>;
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);
/** Blockers only a person clears; RT-1525: an open task too, so the hub asks instead of accepting. */
const EXTRA_KINDS = new Set(['stored_check_failing', 'partner_replied', 'open_tasks']);
const WAIT_KINDS = new Set(['ai_check_missing', 'ai_check_no_verdict']);

const ownQuestion = (options: string[]): boolean =>
  options.length === SELF_ACCEPT_OPTIONS.length && options.every((o, i) => o === SELF_ACCEPT_OPTIONS[i]);

/** RT-1598: a partner filed the request (its creation event), so a line only the partner gives has someone to go to. */
async function partnerFiled(env: Env, id: number): Promise<boolean> {
  const first = await env.DB.prepare("SELECT kind, actor_kind FROM events WHERE request_id = ? AND kind LIKE 'created%' ORDER BY id LIMIT 1")
    .bind(id).first<{ kind: string; actor_kind: string }>();
  return first?.kind === 'created' && first.actor_kind === 'partner';
}

const since = async (env: Env, id: number, kind: string, at: string): Promise<boolean> =>
  !!(await env.DB.prepare('SELECT 1 AS x FROM events WHERE request_id = ? AND kind = ? AND created_at >= ? LIMIT 1').bind(id, kind, at).first());

/** The not-met lines of the current check with their status and provider, numbered as in the AI table. */
async function planLines(env: Env, id: number, check: CurrentCheck): Promise<PlanLine[]> {
  if (check.id === null || check.failing.length === 0) return [];
  const stored = await env.DB.prepare('SELECT verdict_json FROM accept_checks WHERE id = ?').bind(check.id).first<{ verdict_json: string | null }>();
  const verdict = stored?.verdict_json ? readVerdict(stored.verdict_json, id, check.id) : null;
  if (!verdict) return check.failing.map((f) => ({ ...f, status: 'not_met', provider: 'owner' }));
  const rows = await reviewRows(env, check.id, verdict);
  return rows.flatMap((r, index) => {
    const status = r.override ? (r.override.decision === 'not_met' ? 'not_met' : 'met') : r.status;
    return status === 'met' ? [] : [{ line: index + 1, criterion: r.criterion, needed: r.needed, status, provider: r.provider }];
  });
}

/** Whether the gathered evidence changed after the current check was made (so the check never saw it). */
async function evidenceAfterCheck(env: Env, id: number, checkId: number | null): Promise<boolean> {
  if (checkId === null) return false;
  const row = await env.DB.prepare(
    `SELECT (SELECT MAX(e.created_at) FROM events e WHERE e.request_id = ? AND e.kind = ?) AS evidence_at,
            (SELECT c.created_at FROM accept_checks c WHERE c.id = ?) AS check_at`,
  ).bind(id, AUTO_EVIDENCE_EVENT, checkId).first<{ evidence_at: string | null; check_at: string | null }>();
  return !!row?.evidence_at && !!row.check_at && row.evidence_at > row.check_at;
}

const DEMO_WORDS = /\bdemo\b|(tenant|khách|tài khoản) (thử|test)/i;
const REAL_LABEL: Record<RealEvidence, string> = {
  masked_read: 'đọc chỉ đọc qua công cụ vận hành của dự án, đã che dữ liệu cá nhân, có nhật ký',
  demo: 'kiểm trên tenant demo đã đăng ký của dự án',
  dev_phase: 'giai đoạn phát triển: bằng chứng tự thu của lần bàn giao đã đủ',
};

/**
 * RT-1624: the ground on which the hub takes real-data lines of this delivery, under the owner's rules; null: none, so
 * they stay the owner's. A masked read: the acceptance check called a read-only ops tool of the project and got data
 * (inspect_reads outcome 'read'). Demo: the project has an enabled demo entry and the delivery says the check ran on
 * the demo. Dev phase (owner 2026-11-29): the project is in the development phase, where complete gathered evidence
 * is enough (the plan still asks for it: evidenceReady).
 */
async function realEvidence(env: Env, id: number, deliveredAt: string, rule: RealData | null): Promise<RealEvidence | null> {
  if (!rule) return null;
  if (rule.maskedReads) {
    const read = await env.DB.prepare('SELECT 1 AS x FROM inspect_reads WHERE request_id = ? AND actor = ? AND tool = ? AND outcome = ? AND created_at >= ? LIMIT 1')
      .bind(id, READ_ACTOR, READ_TOOL_LOG, READ_DONE, deliveredAt).first();
    if (read) return 'masked_read';
  }
  const row = await env.DB.prepare(
    'SELECT r.project_id AS project, r.verification AS v, r.result AS res, d.enabled AS demo FROM requests r LEFT JOIN project_demos d ON d.project_id = r.project_id AND d.enabled = 1 WHERE r.id = ?',
  ).bind(id).first<{ project: string; v: string | null; res: string | null; demo: number | null }>();
  if (!row) return null;
  if (rule.demo && row.demo === 1 && DEMO_WORDS.test((row.v ?? '') + '\n' + (row.res ?? ''))) return 'demo';
  if (rule.devPhase === 'all' || (rule.devPhase !== null && rule.devPhase.includes(row.project))) return 'dev_phase';
  return null;
}

const evidenceComment = (items: AutoEvidenceItem[]): string =>
  clip(`Bằng chứng tự thu của AI hub cho lần bàn giao này (RT-1521):\n${items.filter((i) => i.key !== 'ai_check')
    .map((i) => `- ${EVIDENCE_LABEL[i.key]}: ${i.detail}${i.link ? ` (${i.link})` : ''}`).join('\n')}`, 4900);

async function accept(ctx: Ctx, id: number, plan: SelfAcceptPlan, check: CurrentCheck, summary: string, at: string, device: DeviceLines | null, real: RealEvidence | null): Promise<void> {
  // RT-1598: the plan judged the lines by the owner-only rule, so the waivers use the same rule (RT-1624: the hard rule
  // when the hub holds its own ground for real-data lines).
  const opts = device ? { sensitive: real ? hardOwnerText : ownerOnlyText } : {};
  const reason = clip(`AI hub tự nghiệm thu (RT-1521): thiếu bằng chứng do nhóm làm đưa, không về luật/tiền/dữ liệu khách, không cần người tại chỗ; ${summary}`, 480);
  for (const l of plan.auto) await waiveAcceptance(ctx, id, { line: l.line, reason }, opts);
  const watchReason = clip(`AI hub nghiệm thu theo owner mode với bằng chứng hiện có + theo dõi sau phát hành ${plan.watchDays} ngày (RT-1598, ngưỡng của chủ): ` +
    `phần thiết bị/dữ liệu thật hoặc chỉ người ngoài nhóm đưa được, không về luật/tiền thật/dữ liệu khách; ${summary}`, 480);
  const realReason = real ? clip('AI hub nghiệm thu dòng dữ liệu thật theo ngưỡng của chủ (RT-1624): bằng chứng tự thu (' + REAL_LABEL[real] + ') + theo dõi sau phát hành ' + plan.watchDays +
    ' ngày; không về luật, thẻ, giấy tờ tuỳ thân hay bí mật; ' + summary, 480) : watchReason;
  for (const l of plan.watch) await waiveAcceptance(ctx, id, { line: l.line, reason: l.why === 'real_data' ? realReason : watchReason }, opts);
  if (plan.partner === 'auto') {
    await waiveAcceptance(ctx, id, { partner_check: true, reason: `Phần này giao cho AI hub; kiểm AI #${check.id} đã đọc và kết luận.` }, opts);
  }
  if (plan.partner === 'watch') await waiveAcceptance(ctx, id, { partner_check: true, reason: watchReason }, opts);
  const waived = await waiverNote(ctx.env, id);
  const head = plan.watchDays > 0
    ? `Nghiệm thu theo owner mode với bằng chứng hiện có + theo dõi sau phát hành ${plan.watchDays} ngày (AI hub, RT-1598): phần thiết bị/dữ liệu thật AI hub không tự kiểm được${device?.autoReopen ? '; tự mở lại nếu thấy vấn đề' : ''}.`
    : 'Tự nghiệm thu (AI hub, RT-1521): các dòng còn lại AI hub kiểm được bằng bằng chứng tự thu, chế độ chủ dự án còn hạn.';
  const note = `${head}\n\n${waived}\nNếu chưa đạt, bấm "Mở lại để bổ sung" và ghi rõ điểm chưa đạt.`;
  await act(ctx, id, 'accept', { note: clip(note, 4900) });
  const partLine = plan.partner === 'auto' || plan.partner === 'watch' ? ['partner_check'] : [];
  const lines = [...plan.auto, ...plan.watch].map((l) => `dòng ${l.line}`).concat(partLine).join(', ');
  await eventStmt(ctx, id, SELF_ACCEPTED_EVENT, clip(`Tự miễn trừ và nghiệm thu: ${lines || 'không còn dòng'}`, 1000), at).run();
  if (plan.watchDays > 0) {
    const watched = plan.watch.map((l) => `dòng ${l.line}`).concat(plan.partner === 'watch' ? ['partner_check'] : []).join(', ');
    await startProxyWatch(ctx, id, plan.watchDays, device?.autoReopen ?? false, watched, at);
  }
}

/** RT-1598: what only the filing partner can give goes to that partner, never to the owner. */
async function toPartner(ctx: Ctx, id: number, plan: SelfAcceptPlan, partnerCheck: string, summary: string, at: string): Promise<void> {
  const note = partnerText(plan, partnerCheck, summary);
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      "UPDATE requests SET waiting_on = 'partner', waiting_note = ?, waiting_until = '', waiting_options = '', updated_at = ? WHERE id = ? AND status = 'delivered'",
    ).bind(note, at, id),
    eventStmt(ctx, id, SELF_TO_PARTNER_EVENT, clip(note, 1000), at),
  ]);
  notify(ctx, id, 'AI hub: chờ bên gửi xác nhận phần của mình', note, { callOwner: false, level: 'action' });
}

async function ask(ctx: Ctx, id: number, plan: SelfAcceptPlan, summary: string, at: string, callOwner = true): Promise<void> {
  const note = questionText(plan, summary);
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      "UPDATE requests SET waiting_on = 'owner', waiting_note = ?, waiting_until = '', waiting_options = ?, updated_at = ? WHERE id = ? AND status = 'delivered'",
    ).bind(note, JSON.stringify(SELF_ACCEPT_OPTIONS), at, id),
    eventStmt(ctx, id, SELF_ASKED_EVENT, clip(note, 1000), at),
  ]);
  notify(ctx, id, 'AI hub: chờ chủ dự án nghiệm thu một chạm', note, { callOwner, level: 'action' });
}

export async function runSelfAccept(sweep: Ctx, row: Row, blockers: Blocker[], now: number, deps: SelfAcceptDeps = {}): Promise<SelfAcceptOutcome> {
  const ctx: Ctx = { ...sweep, actor: ACTOR };
  const env = ctx.env;
  if ((await getSetting(env, SELF_ACCEPT_KEY)).trim().toLowerCase() === 'off') return 'off';
  const id = row.id as number;
  const deliveredAt = String(row.delivered_at ?? '');
  const kinds = new Set(blockers.map((b) => b.kind));
  if (kinds.has('owner_hold') || Number(row.owner_hold ?? 0) === 1 || !deliveredAt) return 'skip';
  if ([...kinds].some((k) => WAIT_KINDS.has(k))) return 'wait';
  const ownerMode = await isOwnerMode(env, now);
  const thresholds = ownerMode ? await readThresholds(env, now) : null;
  const device = thresholds?.deviceLines ?? null;
  const real = device ? await realEvidence(env, id, deliveredAt, thresholds?.realData ?? null) : null;
  const asked = await since(env, id, SELF_ASKED_EVENT, deliveredAt);
  const options = parseOptions(row.waiting_options);
  // A question is already out (ours, or one with options): wait for the tap. A plain hold of the AI check gets the question.
  const outstanding = asked || (kinds.has('waiting_owner') && options.length > 0);
  // RT-1598: our own question still open is planned again under the owner's thresholds (it may no longer be the owner's).
  const replan = outstanding && device !== null && row.waiting_on === 'owner' && ownQuestion(options);
  if (outstanding && !replan) return 'wait';
  if (row.waiting_on === 'partner' && (await since(env, id, SELF_TO_PARTNER_EVENT, deliveredAt))) return 'wait';
  const evidence = await collectEvidence(env, id, now);
  if (!evidence) return 'skip';
  const evidenceReady = evidence.items.every((i) => i.key === 'ai_check' || i.state === 'ok' || i.state === 'na');
  const check = await currentCheck(env, id);
  const plan = planSelfAccept({
    lines: await planLines(env, id, check), partnerCheck: String(row.partner_check ?? ''), evidenceReady,
    hasVerdict: check.state !== 'none' && check.state !== 'failed', ownerMode,
    extra: blockers.filter((b) => EXTRA_KINDS.has(b.kind)).map((b) => b.detail),
    proxy: device ? { watchDays: device.watchDays, partnerFiled: await partnerFiled(env, id), realData: real } : null,
  });
  const at = new Date(now).toISOString();
  const helped = plan.auto.length + plan.watch.length + plan.human.filter((h) => h.why === 'owner_mode').length;
  // Not on a replan: an owner-kind comment while the owner's question is open would itself count as the answer.
  if (!replan && deps.client && evidenceReady && helped > 0 && !(await since(env, id, SELF_EVIDENCE_EVENT, deliveredAt)) && (await evidenceAfterCheck(env, id, check.id))) {
    await addComment(ctx, id, { body: evidenceComment(evidence.items) });
    // Logged before the call, so a check that fails or is refused for budget is not retried for this delivery.
    await eventStmt(ctx, id, SELF_EVIDENCE_EVENT, 'Đã ghi bằng chứng tự thu và chạy lại kiểm AI một lần cho lần bàn giao này.', at).run();
    const rerun = await runAcceptCheck(env, now, deps.client, { requestId: id });
    console.info(JSON.stringify({ event: 'self_accept_rerun', request: id, state: rerun.state, skipped: rerun.skipped }));
    return 'evidence';
  }
  const summary = evidenceSummary(evidence.items);
  if (plan.action === 'accept' || plan.action === 'accept_watch') {
    await accept(ctx, id, plan, check, summary, at, device, real);
    if (real && plan.watch.some((l) => l.why === 'real_data')) console.info(JSON.stringify({ event: 'self_accept_real_data', request: id, evidence: real }));
    return 'accepted';
  }
  if (plan.action === 'to_partner') {
    await toPartner(ctx, id, plan, String(row.partner_check ?? ''), summary, at);
    return 'to_partner';
  }
  if (replan && questionText(plan, summary) === String(row.waiting_note ?? '')) return 'wait';
  // Under the thresholds the owner is called only for what stays theirs (law, real money, customer data).
  const ownersOwn = plan.human.some((h) => h.why === 'sensitive') || plan.partner === 'sensitive';
  await ask(ctx, id, plan, summary, at, !device || ownersOwn);
  return 'asked';
}

