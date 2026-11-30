import { IMAC_MACHINE } from './fleet';
import { AppError, forbidden, invalid, nowIso } from '../env';
import {
  ACTION_LABELS, RULES, STATUS_LABELS, TERMINAL_STATUSES, actionLabel, canDo, nextStatus,
  WAITING_LABELS, WAITING_ON, requestCode, type Action, type CommentKind, type RequestDetail, type Status, type WaitingOn, resumeText, withElements } from '../shared';
import { deliverEvidenceGate } from './deliverGate';
import { CLOUD_PASS_ACTOR_ID, deliverProofGate } from './deliverProof';
import { notify, type NotifyLevel } from './notify';
import { approvalScope } from './complianceScope';
import { APPLIED, UNBLOCK_ACTOR, assertReleasedToAgent, eventStmt, isStaff, type Ctx } from './context';
import { getRequest, loadRow, parseOptions } from './requests';
import { parseTestReport } from './testReport';
import { sealDelivery } from './evidenceDelivery';
import { withIdempotency } from './idempotency';
import { EVIDENCE_NOTE } from './deliveryEvidence';
import { deliveryEvidence } from './evidencePrefill';
import { planPartnerSplit, splitPartnerCheck, undoSplit } from './partnerSplit';
import { isParked, releaseScopeStmts } from './workScopes';
import { raiseBlockerSoon } from './blockerLane';
import { ownerAnswersItself } from './needsInfoSweep';
import { publishEvent } from './eventBus';
import { syncRequestValue } from './valueModel';
import { coverage, coverageGap } from './criteriaCoverage';
import { isSelfDeferral } from './scheduledSweep';
import { loadTuning } from './dispatchTuning';
import { autoVerify } from './partnerGroups';
import { gateAcceptanceChecks, markRegression } from './acceptanceRunner';
import { acceptGate, confirmGates, deliverGates, type AcceptGateInput } from './acceptGate';
import { waiverNote } from './acceptWaiverStore';
import { currentCheck } from './acceptGate';
import { SELF_ACCEPT_OPTIONS } from './selfAcceptPlan';
import { OPEN_TASKS_HOLD_EVENT, openTasksBlock } from './openTasks';
import { deliverSoakEvent, type SoakInput } from './soakCheck';

/**
 * Files sent through a signed upload link (uploadLinks.ts) are stored as the iMac agent, whichever agent asked for the
 * link; an agent of another identity (a cloud session, RT-0401) must still be able to attach them, or its evidence is
 * dropped without a word. People only ever attach their own uploads.
 */
const LINK_UPLOADER_ID = 'agent:imac';
const linkUploader = (ctx: Ctx): string => (ctx.actor.kind === 'agent' ? LINK_UPLOADER_ID : ctx.actor.id);

const IMAC_AGENT_ID = 'agent:imac';
const START_LEASE_MS = 2 * 3600_000;

export interface ActionInput extends SelfCheckInput, AcceptGateInput, SoakInput {
  note?: string;
  solution?: string;
  result?: string;
  /** Files uploaded for this reply (drafts) that become part of it. */
  attachment_ids?: string[];
  /** Deliver: evidence per acceptance criterion (RT-0396), validated by deliveryEvidence.ts. */
  evidence?: unknown;
  /** Deliver: why stored acceptance checks that fail are not blocking (RT-1050 D); logged as an event. */
  skip_acceptance_checks?: string;
  /** Deliver: why a change/feature/bug has no automated tests (RT-1352); logged as an event. */
  no_tests_reason?: string;
  /** Deliver: why a UI-visible change has no screenshot (RT-1353) / a feature or bug has no task (RT-1354); logged as events. */
  no_screenshot_reason?: string;
  no_tasks_reason?: string;
  /** Deliver: why tasks of the request are still open at hand-over (RT-1525); logged and shown on the acceptance check. */
  open_tasks_reason?: string;
}

const NOTE_KIND: Partial<Record<Action, CommentKind>> = {
  request_info: 'question', resubmit: 'answer', approve: 'decision', reject: 'decision',
};

function cleanIds(ids: string[] | undefined): string[] {
  return (ids ?? []).filter((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)).slice(0, 20);
}

/** Inserts a comment and attaches the caller's draft files to it; both only if the guarded update applied. */
function commentStmts(
  ctx: Ctx, requestId: number, body: string, kind: CommentKind, internal: boolean, attachmentIds: string[],
  at: string, guarded: boolean,
): D1PreparedStatement[] {
  const db = ctx.env.DB;
  const guard = guarded ? ` WHERE ${APPLIED}` : '';
  const guardBinds = guarded ? [requestId, at] : [];
  const stmts = [
    db.prepare(
      `INSERT INTO comments (request_id, author, author_kind, body, internal, source, kind, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?${guard}`,
    ).bind(requestId, ctx.actor.name, ctx.actor.kind, body, internal ? 1 : 0, ctx.actor.source, kind, at, ...guardBinds),
  ];
  if (attachmentIds.length > 0) {
    // Runs right after the insert above in the same transaction, so MAX(id) is that comment.
    stmts.push(
      db.prepare(
        `UPDATE attachments SET draft = 0,
           comment_id = (SELECT MAX(id) FROM comments WHERE request_id = ? AND created_at = ?)
         WHERE request_id = ? AND draft = 1 AND uploaded_by IN (?, ?) AND id IN (${attachmentIds.map(() => '?').join(',')})
           AND EXISTS (SELECT 1 FROM comments WHERE request_id = ? AND created_at = ?)`,
      ).bind(requestId, at, requestId, ctx.actor.id, linkUploader(ctx), ...attachmentIds, requestId, at),
    );
  }
  return stmts;
}

/**
 * Applies a workflow action. With an idempotency key (used for deliver, RT-0367) a repeat of the same call returns the
 * first result instead of acting again or failing on the changed status.
 */
export async function act(ctx: Ctx, id: number, action: Action, input: ActionInput = {}, idempotencyKey?: string): Promise<RequestDetail> {
  return withIdempotency(ctx.env, `${action}:${ctx.actor.id}:${id}`, idempotencyKey, input, () => applyAction(ctx, id, action, input));
}

async function applyAction(ctx: Ctx, id: number, action: Action, input: ActionInput): Promise<RequestDetail> {
  const row = await loadRow(ctx, id);
  const status = row.status as Status;
  if (!RULES[action]) throw invalid('Thao tác không hợp lệ.');
  if (!RULES[action].by.includes(ctx.actor.kind)) throw forbidden();
  if (!canDo(action, status, ctx.actor.kind)) {
    throw new AppError(409, 'WRONG_STATUS', `Không thể "${ACTION_LABELS[action]}" khi yêu cầu đang ở trạng thái "${STATUS_LABELS[status]}".`);
  }
  assertReleasedToAgent(ctx, row);
  // RT-1533: with the deliver assist on, boxes left empty are prefilled from the hub's own evidence before the check.
  const prefill = action === 'deliver' ? await deliveryEvidence(ctx, row, input, [ctx.actor.id, linkUploader(ctx)]) : null;
  const evidence = prefill?.evidence ?? null;
  // Evidence files are posted with the delivery note, so a delivery that carries files always has one.
  const note = (input.note ?? '').trim() || (evidence?.drafts.length ? EVIDENCE_NOTE : '');
  if (note.length > 5000) throw invalid('Nội dung tối đa 5000 ký tự.', { note: 'Tối đa 5000 ký tự.' });
  if (RULES[action].noteRequired && note.length < 5) {
    throw invalid('Cần ghi rõ nội dung cho thao tác này.', { note: 'Nhập ít nhất 5 ký tự.' });
  }
  // RT-0553: the owner answering with "request info" on work only the owner side answers would park it for good.
  if (action === 'request_info' && await ownerAnswersItself(ctx, row)) return ownerReply(ctx, row, note, cleanIds(input.attachment_ids));
  const solution = (input.solution ?? (row.solution as string) ?? '').trim();
  const result = (input.result ?? (row.result as string) ?? '').trim();
  if (action === 'deliver' && (solution.length < 10 || result.length < 10)) {
    throw invalid('Bàn giao cần có giải pháp và kết quả.', {
      solution: 'Mô tả giải pháp đã làm (ít nhất 10 ký tự).', result: 'Mô tả kết quả và cách kiểm tra (ít nhất 10 ký tự).',
    });
  }

  const verified = action === 'deliver' ? await verifiedCheck(ctx, row, input) : null; // RT-1050 B+C
  // RT-1533: the part only a person can check may move to a child request, so this one closes now.
  const splitPlan = verified ? await planPartnerSplit(ctx.env, row, verified, Date.parse(nowIso())) : null;
  let check: SelfCheck | null = splitPlan?.check ?? verified;
  const tests = action === 'deliver' ? parseTestReport(input.tests) : null;
  // RT-1531: "code live, soak running"; refused while the setting is off, so it is checked with the input.
  const soakEvent = action === 'deliver' ? await deliverSoakEvent(ctx.env, input, Date.parse(nowIso())) : null;
  // RT-1050 D: after every input check, so a deliver refused for its format records nothing; its events join the batch below.
  const gateEvents = action === 'deliver' ? await gateAcceptanceChecks(ctx, id, input.skip_acceptance_checks) : [];
  if (action === 'deliver') { // RT-1352
    gateEvents.push(...prefill?.events ?? []);
    gateEvents.push(...await deliverEvidenceGate(ctx.env, id, {
      type: String(row.type ?? ''), tests, noTestsReason: input.no_tests_reason ?? '', verification: check?.verification ?? '',
    }, Date.parse(nowIso())));
    gateEvents.push(...await deliverProofGate(ctx.env, id, { // RT-1353 + RT-1354
      row, fileIds: cleanIds([...(input.attachment_ids ?? []), ...(evidence?.drafts ?? [])]),
      noScreenshotReason: input.no_screenshot_reason ?? '', noTasksReason: input.no_tasks_reason ?? '',
      openTasksReason: input.open_tasks_reason ?? '', cloudPass: ctx.actor.id === CLOUD_PASS_ACTOR_ID,
    }));
  }
  // RT-1418/1419/1420: site-only work needs partner_check, a delivery after a reopen answers the last AI check line by
  // line, and while that check has open lines the delivery waits for the check to run again instead of closing.
  const held = action === 'deliver'
    ? await deliverGates(ctx, row, { verification: check?.verification, partner_check: splitPlan?.partnerCheck ?? check?.partnerCheck ?? input.partner_check }, check?.closes === true)
    : null;
  if (held) gateEvents.push(...held.events);
  if (soakEvent) gateEvents.push(soakEvent);
  // RT-1418/1419: accept follows the current AI check (waivers per open line) and a confirmed partner_check.
  const acceptStmts = action === 'accept' ? await acceptGate(ctx, row, { ...input, note }) : null;
  // RT-1525: a delivery with an open task never closes by itself; it waits in delivered for a person.
  const tasksHold = action === 'deliver' && check?.closes === true ? await openTasksBlock(ctx.env, id) : '';
  if (tasksHold) gateEvents.push({ kind: OPEN_TASKS_HOLD_EVENT, detail: `${tasksHold} Bàn giao chờ người nghiệm thu, không tự đóng.` });
  // Checked by the team with nothing left for the partner: the request closes instead of waiting for them.
  const split = splitPlan && verified // RT-1533
    ? await splitPartnerCheck(ctx, row, splitPlan, verified, check?.closes === true && !held?.holdClose && !tasksHold) : null;
  if (split) { check = split.check; gateEvents.push(...split.events); }
  const closes = check?.closes === true && !held?.holdClose && !tasksHold;
  const to = closes ? 'accepted' : nextStatus(action, (row.resume_status as Status) ?? null, status);
  const at = nowIso();
  // Any step forward ends whatever the work was waiting on.
  const sets = ['status = ?', 'updated_at = ?', "waiting_on = ''", "waiting_note = ''", "waiting_until = ''", "waiting_options = ''", 'waiting_blocked_by = NULL'];
  const binds: unknown[] = [to, at];
  const set = (column: string, value: unknown): void => { sets.push(`${column} = ?`); binds.push(value); };
  if (action === 'request_info') set('resume_status', status);
  if (action === 'resubmit') set('resume_status', null);
  if (action === 'approve' || action === 'reject') {
    set('decided_by', ctx.actor.name); set('decided_at', at); set('decision_note', note);
  }
  if (action === 'start' && !row.started_at) set('started_at', at);
  // The iMac starting work holds it, so the cloud dispatcher does not hand the same request to a cloud session
  // seconds later (RT-0479, RT-0482 were both taken twice). Cloud sessions hold theirs through the dispatcher.
  if (action === 'start' && ctx.actor.id === IMAC_AGENT_ID && (!row.claimed_by || String(row.claim_until ?? '') <= at)) {
    set('claimed_by', IMAC_MACHINE); set('claim_account', IMAC_MACHINE); set('claim_until', new Date(Date.parse(at) + START_LEASE_MS).toISOString());
  }
  if (action === 'deliver') { set('solution', solution); set('result', result); set('delivered_at', at); }
  if (check) { set('verification', check.verification); set('partner_check', check.partnerCheck); }
  const audited = closes && drawnForAudit(ctx);
  if (action === 'deliver') set('audit', audited ? 'pending' : '');
  // Each delivery carries its own report: a new one without tests drops the previous delivery's.
  if (action === 'deliver') set('test_report', tests ? JSON.stringify(tests) : null);
  // Likewise its own evidence per criterion: a delivery without boxes drops the previous delivery's. Picked elements
  // (Orca F2) are not a delivery's and stay.
  if (action === 'deliver') set('evidence_items', withElements(evidence ? evidence.items : [], row.evidence_items));
  // Sending a closed request back answers a pending cross-check: it did not pass.
  if (action === 'reopen' && row.audit === 'pending') set('audit', 'failed');
  if (TERMINAL_STATUSES.includes(to)) set('closed_at', at);
  if (action === 'reopen') set('closed_at', null);

  const db = ctx.env.DB;
  const stmts: D1PreparedStatement[] = [
    // Guarded by the status we read: a second click or a racing actor changes nothing.
    db.prepare(`UPDATE requests SET ${sets.join(', ')} WHERE id = ? AND status = ?`).bind(...binds, id, status),
    eventStmt(ctx, id, `action:${action}`, `${STATUS_LABELS[status]} → ${STATUS_LABELS[to]}${closes ? ' (đã tự kiểm tra)' : ''}`, at, true),
  ];
  for (const e of gateEvents) stmts.push(eventStmt(ctx, id, e.kind, e.detail, at, true));
  if (acceptStmts) stmts.push(...acceptStmts(at));
  if (note) {
    stmts.push(...commentStmts(ctx, id, note, NOTE_KIND[action] ?? 'comment', false, cleanIds([...(input.attachment_ids ?? []), ...(evidence?.drafts ?? [])]), at, true));
  }
  if (BLOCKER_DONE.includes(to)) stmts.push(...resumeHubWaits(ctx, id, to, at));
  // Approval never waives compliance: the parts the pre-review found non-compliant are cut from the scope in writing,
  // and the requester reads that scope in the approval e-mail too (RT-0234).
  const scope = action === 'approve' ? await approvalScope(ctx, id) : null;
  if (scope) stmts.push(...commentStmts(ctx, id, scope, 'comment', false, [], at, true));
  // The planned date known at approval is the one the requester is told; a later slip is e-mailed (RT-0234).
  if (action === 'approve') stmts.push(db.prepare('UPDATE requests SET told_planned_date = planned_date WHERE id = ?').bind(id));
  const results = await db.batch(stmts);
  if ((results[0]?.meta.changes ?? 0) === 0) {
    if (split?.childId) await undoSplit(ctx, split.childId, id); // RT-1533
    throw new AppError(409, 'CONFLICT', 'Yêu cầu vừa được người khác cập nhật. Tải lại rồi thử lại.');
  }
  // Every delivery, whichever door it came through, gets a signed evidence bundle (RT-0517); it never undoes the deliver.
  // RT-1050 D: the passing checks join the regression suite before the bundle is sealed, so the bundle sees them.
  if (action === 'deliver') ctx.defer(markRegression(ctx.env, id).then(() => sealDelivery(ctx, id)));
  // RT-0522: an approved request is pushed to dispatch now, not at the next cron round; never fails the approval.
  if (action === 'approve') ctx.defer(publishEvent(ctx.env, 'approved', id, at));
  // RT-0524: a closed request gets its value estimate; a reopened one loses it until it closes again.
  if (TERMINAL_STATUSES.includes(to) || action === 'reopen') ctx.defer(syncRequestValue(ctx.env, id, TERMINAL_STATUSES.includes(to)));
  notify(
    ctx, id, `${ctx.actor.name}: ${actionLabel(action, status)} → ${STATUS_LABELS[to]}`,
    [note, scope && !note.includes(scope) ? scope : '', check ? checkSummary(check) : '', audited ? AUDIT_ASK : ''].filter(Boolean).join('\n\n') || undefined,
    { callOwner: audited, level: audited ? 'action' : ACTION_LEVEL[action] },
  );
  return getRequest(ctx, id);
}

/**
 * The owner's "request info" taken as their reply (RT-0553; who qualifies: ownerAnswersItself): the status stays, the note is recorded as an answer, and a
 * wait on a person (or a schedule) becomes due now, so the watcher hands the request back to its session.
 */
async function ownerReply(ctx: Ctx, row: Record<string, unknown>, note: string, files: string[]): Promise<RequestDetail> {
  const id = row.id as number;
  const status = row.status as Status;
  const at = nowIso();
  const db = ctx.env.DB;
  const handBack = status === 'in_progress' && ['owner', 'partner', 'scheduled'].includes(String(row.waiting_on ?? ''));
  const detail = `Chủ dự án dùng "${ACTION_LABELS.request_info}" để trả lời phần chỉ phía chủ dự án trả lời được: đã ghi nhận là câu trả lời, giữ trạng thái "${STATUS_LABELS[status]}"${handBack ? '; AI sẽ làm tiếp' : ''}`;
  const results = await db.batch([
    db.prepare(
      handBack
        ? "UPDATE requests SET updated_at = ?, waiting_on = 'scheduled', waiting_note = ?, waiting_until = ?, waiting_options = '', waiting_blocked_by = NULL WHERE id = ? AND status = ?"
        : 'UPDATE requests SET updated_at = ? WHERE id = ? AND status = ?',
    ).bind(...(handBack ? [at, `Chủ dự án đã trả lời: ${clipAnswer(note)}. AI làm tiếp.`, at] : [at]), id, status),
    ...commentStmts(ctx, id, note, 'answer', false, files, at, true),
    eventStmt(ctx, id, 'answered', detail, at, true),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0) {
    throw new AppError(409, 'CONFLICT', 'Yêu cầu vừa được người khác cập nhật. Tải lại rồi thử lại.');
  }
  if (handBack) ctx.defer(publishEvent(ctx.env, 'answered', id, at)); // the answer is due now: dispatch at once (RT-0522)
  notify(ctx, id, `${ctx.actor.name} trả lời (ghi nhận thay cho "${ACTION_LABELS.request_info}")`, note, { level: 'action' });
  return getRequest(ctx, id);
}

/**
 * The capability a hub wait needed has been handed over (or dropped): every request waiting on it becomes due now, so the
 * watcher hands it back to its project session, which reads the hand-over and continues (RT-0194).
 */
function resumeHubWaits(ctx: Ctx, blocker: number, to: Status, at: string): D1PreparedStatement[] {
  const db = ctx.env.DB;
  // Guarded like the step's own event: nothing resumes when the step itself lost a race.
  const due = `waiting_on = 'hub' AND waiting_blocked_by = ? AND status = 'in_progress' AND waiting_until = '' AND ${APPLIED}`;
  const detail = `${requestCode(blocker)} ${STATUS_LABELS[to].toLowerCase()}: phần đang chờ đã xong, AI sẽ làm tiếp`;
  return [
    db.prepare(`INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) SELECT id, ?, ?, 'answered', ?, ? FROM requests WHERE ${due}`)
      .bind(UNBLOCK_ACTOR.name, UNBLOCK_ACTOR.kind, detail, at, blocker, blocker, at),
    // Like an owner's answer, the wait becomes a due schedule, so the cloud dispatcher (which takes only due schedules)
    // and the watcher both hand it back (RT-0341..0345 stayed on the hub after RT-0340 was delivered).
    db.prepare(`UPDATE requests SET waiting_on = 'scheduled', waiting_note = ?, waiting_until = ?, waiting_options = '', waiting_blocked_by = NULL, updated_at = ? WHERE ${due}`)
      .bind(`${detail}.`, at, at, blocker, blocker, at),
  ];
}

/**
 * How loud each step is (ADR 0032): what hands work to someone is an action, a decision is a milestone, starting
 * work is routine. A step the partner takes and the owner must answer (resubmit, reopen) stays an action.
 */
const ACTION_LEVEL: Record<string, NotifyLevel | undefined> = {
  start: 'routine', request_info: 'action', deliver: 'action', resubmit: 'action', reopen: 'action',
  approve: 'milestone', reject: 'milestone', accept: 'milestone', cancel: 'milestone',
};

interface SelfCheck { verification: string; partnerCheck: string; closes: boolean }

/** A self-check counts only when it says where it was done: a web address, a command, a path, or a named place. */
const EVIDENCE = /https?:\/\/|\b[a-z0-9-]+(\.[a-z0-9-]+)+\b|`[^`]+`|(^|\s)\/[\w.-]+|nơi kiểm tra\s*:/i;
const AUDIT_ASK = 'Yêu cầu này được chọn ngẫu nhiên để kiểm tra chéo: nhờ bạn mở sản phẩm kiểm lại một lần, đạt thì bấm "Đã kiểm, đạt", chưa đạt thì mở lại kèm lý do.';

/** About one in AUDIT_ONE_IN requests the team closes by itself is handed to a person to check again. */
function drawnForAudit(ctx: Ctx): boolean {
  const oneIn = Number(ctx.env.AUDIT_ONE_IN ?? '5');
  return Number.isFinite(oneIn) && oneIn >= 1 && Math.random() < 1 / oneIn;
}

/**
 * A self-check must account for every acceptance criterion (RT-0862, ADR 0113): what was verified plus what is handed to
 * the partner, one line per criterion at least, each criterion matched by number or by its words. Refused otherwise,
 * with the uncovered criteria named, so the session fixes the delivery instead of it being sent back later.
 */
function assertCriteriaCovered(criteria: string, check: SelfCheck): void {
  if (!check.verification) return; // nothing claimed as verified: the partner and the AI acceptance check judge it
  const gap = coverageGap(coverage(criteria, check.verification, check.partnerCheck));
  if (gap) throw invalid(gap, { verification: gap });
}

function selfCheck(input: SelfCheckInput, criteria: string): SelfCheck {
  const check = readSelfCheck(input);
  assertCriteriaCovered(criteria, check);
  return check;
}

function readSelfCheck(input: SelfCheckInput): SelfCheck {
  const verification = (input.verification ?? '').trim();
  const partnerCheck = (input.partner_check ?? '').trim();
  if (verification.length > 5000 || partnerCheck.length > 5000) throw invalid('Nội dung kiểm tra tối đa 5000 ký tự.');
  if (verification.length > 0 && verification.length < 10) {
    throw invalid('Cần ghi rõ đã kiểm tra những gì.', { verification: 'Nêu từng điều đã kiểm tra và kết quả (ít nhất 10 ký tự).' });
  }
  if (verification.length > 0 && (verification.length < 30 || !EVIDENCE.test(verification))) {
    throw invalid('Phần tự kiểm tra cần có bằng chứng: kiểm tra ở đâu và đã thấy gì.', {
      verification: 'Ghi nơi đã kiểm tra (địa chỉ trang, lệnh đã chạy, hoặc một dòng "Nơi kiểm tra: …" cho máy/thiết bị) và điều đã thấy ở đó, ít nhất 30 ký tự.',
    });
  }
  if (partnerCheck.length > 0 && partnerCheck.length < 10) {
    throw invalid('Cần ghi rõ đối tác phải kiểm tra gì.', { partner_check: 'Nêu việc đối tác cần kiểm tra (ít nhất 10 ký tự).' });
  }
  return { verification, partnerCheck, closes: verification.length > 0 && partnerCheck.length === 0 };
}

/**
 * RT-1050 B+C: the self-check, then the hub runs the verifiers of the groups the partner_check names. Passing groups leave
 * the partner_check and their evidence joins the verification (so the request can close); a verifier that cannot pass refuses.
 */
async function verifiedCheck(ctx: Ctx, row: Record<string, unknown>, input: SelfCheckInput): Promise<SelfCheck> {
  const check = selfCheck(input, String(row.acceptance_criteria ?? ''));
  const auto = await autoVerify(ctx.env, String(row.project_id), check.partnerCheck);
  // Evidence alone never closes: the team's own verification (covering the criteria) must exist too.
  if (auto.evidence === '' || !check.verification) return check;
  const verification = `${check.verification}\n\nBằng chứng bộ kiểm do hub chạy:\n${auto.evidence}`.trim();
  const partnerCheck = auto.partnerCheck.trim();
  return { verification, partnerCheck, closes: verification.length > 0 && partnerCheck.length === 0 };
}

const checkSummary = (check: SelfCheck): string => [
  check.partnerCheck ? `Cần bạn kiểm tra: ${check.partnerCheck}` : '',
  check.verification ? `Đã tự kiểm tra: ${check.verification}` : '',
].filter(Boolean).join('\n\n');

export interface SelfCheckInput {
  /** What was checked on the running product, criterion by criterion. */
  verification?: string;
  /** What only the partner can check. Empty together with a verification = nothing left for them to accept. */
  partner_check?: string;
  /** Automated test results of this delivery (testReport.ts); optional. */
  tests?: unknown;
}

/**
 * A delivery that still waits for acceptance is checked by the team afterwards: with nothing left for the
 * partner it closes; otherwise it keeps waiting and now says exactly what the partner has to check.
 */
/** A closed request waits on nobody: the owner hold an acceptance check put on a delivery ends with it (RT-0622 kept one). */
const CLEAR_WAIT = ", waiting_on = '', waiting_note = '', waiting_until = '', waiting_options = '', waiting_blocked_by = NULL";

export async function confirmDelivery(ctx: Ctx, id: number, input: SelfCheckInput): Promise<RequestDetail> {
  if (!isStaff(ctx)) throw forbidden();
  const row = await loadRow(ctx, id);
  if (row.status !== 'delivered') {
    throw new AppError(409, 'WRONG_STATUS', `Chỉ kiểm tra bàn giao khi yêu cầu đang "${STATUS_LABELS.delivered}".`);
  }
  if (!selfCheck(input, String(row.acceptance_criteria ?? '')).verification) throw invalid('Cần ghi rõ đã kiểm tra những gì.', { verification: 'Bắt buộc.' });
  const check = await verifiedCheck(ctx, row, input); // RT-1050 B+C
  const tests = parseTestReport(input.tests);
  const gateEvents = await confirmGates(ctx, row, check.partnerCheck, check.closes); // RT-1418 + RT-1419
  // RT-1525: an open task keeps the delivery waiting for a person, whatever the team checked.
  const tasksHold = check.closes ? await openTasksBlock(ctx.env, id) : '';
  if (tasksHold) gateEvents.push({ kind: OPEN_TASKS_HOLD_EVENT, detail: `${tasksHold} Chờ người nghiệm thu, không tự đóng.` });
  const closes = check.closes && !tasksHold;
  // RT-1473: lines the owner waived are named in the stored verification so the close is never silent about them.
  const waived = closes ? await waiverNote(ctx.env, id) : '';
  const verification = [check.verification, waived].filter(Boolean).join('\n\n');
  const to: Status = closes ? 'accepted' : 'delivered';
  const audited = closes && drawnForAudit(ctx);
  const at = nowIso();
  const db = ctx.env.DB;
  const results = await db.batch([
    db.prepare(
      `UPDATE requests SET status = ?, verification = ?, partner_check = ?, updated_at = ?, closed_at = ?, audit = ?,
         test_report = COALESCE(?, test_report)${closes ? CLEAR_WAIT : ''}
       WHERE id = ? AND status = 'delivered'`,
    ).bind(to, verification, check.partnerCheck, at, closes ? at : null, audited ? 'pending' : '', tests ? JSON.stringify(tests) : null, id),
    eventStmt(ctx, id, 'self_check', closes ? `${STATUS_LABELS.delivered} → ${STATUS_LABELS.accepted} (đã tự kiểm tra)` : tasksHold ? 'Đã tự kiểm tra; còn nhiệm vụ mở nên chờ người nghiệm thu' : 'Cần đối tác kiểm tra', at, true),
    ...gateEvents.map((e) => eventStmt(ctx, id, e.kind, e.detail, at, true)),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0) {
    throw new AppError(409, 'CONFLICT', 'Yêu cầu vừa được người khác cập nhật. Tải lại rồi thử lại.');
  }
  if (closes) ctx.defer(syncRequestValue(ctx.env, id, true)); // RT-0524
  notify(
    ctx, id,
    closes ? `${ctx.actor.name} đã tự kiểm tra kết quả → ${STATUS_LABELS.accepted}` : `${ctx.actor.name} đã kiểm tra, còn phần cần bạn xác nhận`,
    [checkSummary(check), tasksHold, audited ? AUDIT_ASK : ''].filter(Boolean).join('\n\n'),
    { callOwner: audited, level: audited || !closes ? 'action' : 'milestone' },
  );
  return getRequest(ctx, id);
}

/** The owner or the partner looked at a request drawn for a cross-check and found it fine. Not fine = reopen. */
export async function passAudit(ctx: Ctx, id: number): Promise<RequestDetail> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'partner') throw forbidden();
  const row = await loadRow(ctx, id);
  if (row.status !== 'accepted' || row.audit !== 'pending') {
    throw new AppError(409, 'WRONG_STATUS', 'Yêu cầu này không còn chờ kiểm tra chéo.');
  }
  const at = nowIso();
  const db = ctx.env.DB;
  const results = await db.batch([
    db.prepare("UPDATE requests SET audit = 'passed', updated_at = ? WHERE id = ? AND audit = 'pending'").bind(at, id),
    eventStmt(ctx, id, 'audit', 'Kiểm tra chéo: đạt', at, true),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0) {
    throw new AppError(409, 'CONFLICT', 'Yêu cầu vừa được người khác cập nhật. Tải lại rồi thử lại.');
  }
  notify(ctx, id, `${ctx.actor.name} đã kiểm tra chéo: đạt`);
  return getRequest(ctx, id);
}

export interface CommentInput { body?: string; internal?: boolean; attachment_ids?: string[] }

export async function addComment(ctx: Ctx, id: number, input: CommentInput): Promise<RequestDetail> {
  if (ctx.actor.kind === 'viewer') throw forbidden();
  const row = await loadRow(ctx, id);
  assertReleasedToAgent(ctx, row);
  const body = (input.body ?? '').trim();
  if (body.length < 1) throw invalid('Nhập nội dung bình luận.', { body: 'Nhập nội dung.' });
  if (body.length > 5000) throw invalid('Bình luận tối đa 5000 ký tự.', { body: 'Tối đa 5000 ký tự.' });
  // Only the team can write notes the partner does not see.
  const internal = input.internal === true && isStaff(ctx);
  const at = nowIso();
  const db = ctx.env.DB;
  const files = cleanIds(input.attachment_ids);
  // The side the work waits on answers it; the owner may also answer for the requester (RT-0873), so an owner's
  // public reply on a "waiting for the requester" request no longer leaves it parked.
  const byPerson = ctx.actor.kind === 'owner' || ctx.actor.kind === 'partner';
  const answers = row.status === 'in_progress' && byPerson && answersWait(ctx, row.waiting_on) && (ctx.actor.kind === row.waiting_on || !internal);
  await db.batch([
    ...commentStmts(ctx, id, body, 'comment', internal, files, at, false),
    db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').bind(at, id),
    // The side the work waits on has answered: the wait is due now, so the watcher hands the request back to its session.
    ...(answers
      ? [
        // The wait is over for that person: it becomes a due schedule, so no screen still says "waiting for the owner".
        db.prepare("UPDATE requests SET waiting_on = 'scheduled', waiting_note = ?, waiting_until = ?, waiting_options = '' WHERE id = ?")
          .bind(`${ctx.actor.kind === 'owner' ? 'Chủ dự án' : 'Người gửi'} đã trả lời: ${clipAnswer(body)}. AI làm tiếp.`, at, id),
        eventStmt(ctx, id, 'answered', 'Đã trả lời phần đang chờ; AI sẽ làm tiếp', at),
      ]
      : []),
  ]);
  // The answer makes the request due now: pushed to dispatch at once instead of the next cron round (RT-0522).
  if (answers) ctx.defer(publishEvent(ctx.env, 'answered', id, at));
  const attached = files.length > 0 ? ` · 📎 ${files.length} tệp` : '';
  notify(ctx, id, `${ctx.actor.name} bình luận${internal ? ' (nội bộ)' : ''}${attached}`, body, { internal });
  return getRequest(ctx, id);
}

const clipAnswer = (body: string): string => {
  // The note already says "đã trả lời", so the typed-answer prefix and a closing full stop are dropped.
  const flat = body.replace(/\s+/g, ' ').trim().replace(/^Trả lời:\s*/, '').replace(/[.。]+$/, '');
  return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat;
};

export interface WaitingInput { waiting_on?: string; note?: string; resume_at?: string; options?: unknown; blocked_by?: string }
const MAX_WAIT_MS = 90 * 24 * 3600 * 1000;
/** A capability counts as handed over once its request reaches one of these; the hub waits on it then resume. */
const BLOCKER_DONE: readonly Status[] = ['delivered', 'accepted', 'rejected', 'cancelled'];

/** 2-4 distinct short answers, or null when none were given. */
export function cleanOptions(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  // Rich options {label, description, risk, recommended} (RT-0864) are stored by their label: the one-tap answer.
  const labelOf = (item: unknown): string =>
    (item !== null && typeof item === 'object' ? String((item as { label?: unknown }).label ?? '') : String(item)).trim();
  const given = Array.isArray(value) ? value.map(labelOf).filter(Boolean) : null;
  if (!given || given.length < 2 || given.length > 4 || given.some((item) => item.length > 80) || new Set(given).size !== given.length) {
    throw invalid('Phương án trả lời không hợp lệ.', { options: 'Đưa 2–4 phương án khác nhau, mỗi phương án tối đa 80 ký tự.' });
  }
  return given;
}

/** The open request that builds the capability a hub wait needs. */
async function blockerOf(ctx: Ctx, id: number, ref: string): Promise<{ id: number; code: string; title: string }> {
  const match = /^(?:rt-?)?(\d+)$/i.exec(ref.trim());
  if (!match) {
    throw invalid('Chờ AI hub cần nêu yêu cầu đang xây năng lực đó.', { blocked_by: 'Mã yêu cầu xây năng lực, ví dụ RT-0164; chưa có thì tạo yêu cầu trước.' });
  }
  const blocker = Number(match[1]);
  const row = await ctx.env.DB.prepare('SELECT id, title, status FROM requests WHERE id = ?').bind(blocker).first<{ id: number; title: string; status: Status }>();
  if (!row || row.id === id) throw invalid('Không tìm thấy yêu cầu xây năng lực.', { blocked_by: 'Mã yêu cầu khác yêu cầu này và phải tồn tại.' });
  if (BLOCKER_DONE.includes(row.status)) {
    throw invalid(`${requestCode(row.id)} đã ${STATUS_LABELS[row.status].toLowerCase()}: năng lực không còn chờ, hãy làm tiếp.`, { blocked_by: 'Yêu cầu này đã khép.' });
  }
  return { id: row.id, code: requestCode(row.id), title: row.title };
}

/**
 * A hub wait becomes work on the request that builds the capability (RT-0339): one open task there, linked back to the
 * waiting request, so the builder's session sees it in its task list instead of a note nobody reads. Waiting again
 * updates that task rather than adding another. A builder parked on a schedule is made due now so it picks the task up.
 * When the task is done or cancelled the waiting request resumes at once (see updateTask in work.ts).
 */
async function capabilityTask(ctx: Ctx, id: number, blocker: number, note: string, at: string): Promise<D1PreparedStatement[]> {
  const db = ctx.env.DB;
  const title = `Năng lực cho ${requestCode(id)}: ${note}`.slice(0, 300);
  const open = await db.prepare("SELECT id FROM tasks WHERE request_id = ? AND unblocks_request_id = ? AND status IN ('todo', 'doing')")
    .bind(blocker, id).first<{ id: number }>();
  const wake = db.prepare("UPDATE requests SET waiting_until = ?, updated_at = ? WHERE id = ? AND status = 'in_progress' AND waiting_on = 'scheduled' AND waiting_until > ?")
    .bind(at, at, blocker, at);
  if (open) {
    return [db.prepare('UPDATE tasks SET title = ?, note = ?, updated_at = ? WHERE id = ?').bind(title, note.slice(0, 2000), at, open.id), wake];
  }
  return [
    db.prepare(
      `INSERT INTO tasks (request_id, title, status, estimate_hours, note, created_by, created_at, updated_at, unblocks_request_id)
       VALUES (?, ?, 'todo', NULL, ?, ?, ?, ?, ?)`,
    ).bind(blocker, title, `${requestCode(id)} chờ AI hub: làm xong task này thì ${requestCode(id)} tự làm tiếp.`, ctx.actor.name, at, at, id),
    eventStmt(ctx, blocker, 'task_added', title, at),
    wake,
  ];
}

/**
 * Work under way that cannot move says so: who it waits on and for what (RT-0194). owner: a decision only the owner can
 * make, always asked as a question with 2-4 one-tap answers, so the owner is never called without knowing what to do.
 * partner: something only the requesting side can answer or provide. scheduled: the AI continues at a set time. hub: the
 * AI hub lacks a capability, built by the request named in blocked_by; nobody is called and that request's hand-over
 * resumes this one (see act). An empty waiting_on means the work continues. A wait on a person is resumed by their
 * answer alone (see addComment), never by the clock.
 * A park releases the request's holder (RT-0735; owner 29/11 for every holder and every park): its session steps away
 * until the time comes or the answer arrives, and a stale holder (cloud or iMac) made the request look taken. `keepClaim` is only for the dispatcher's own "working" park.
 */
export async function setWaiting(
  ctx: Ctx, id: number, input: WaitingInput, opts: { keepClaim?: boolean; decision?: boolean } = {},
): Promise<RequestDetail> {
  if (!isStaff(ctx)) throw forbidden();
  const row = await loadRow(ctx, id);
  if (row.status !== 'in_progress') {
    throw new AppError(409, 'WRONG_STATUS', `Chỉ ghi "đang chờ" khi yêu cầu ở trạng thái "${STATUS_LABELS.in_progress}".`);
  }
  const on = (input.waiting_on ?? '').trim();
  const note = (input.note ?? '').trim();
  if (on !== '' && !(WAITING_ON as readonly string[]).includes(on)) {
    throw invalid('waiting_on phải là owner, partner, scheduled, hub hoặc để trống.', { waiting_on: 'Giá trị không hợp lệ.' });
  }
  if (on !== '' && (note.length < 10 || note.length > 2000)) {
    throw invalid('Cần ghi rõ đang chờ điều gì.', { note: 'Nêu việc đang chờ và ai cần làm gì (10–2000 ký tự).' });
  }
  const at = nowIso();
  let until = '';
  let deferred = false;
  const resumeAt = (input.resume_at ?? '').trim();
  if (on === 'scheduled') {
    const time = Date.parse(resumeAt);
    const from = Date.parse(at);
    if (Number.isNaN(time) || time <= from || time > from + MAX_WAIT_MS) {
      throw invalid('Đặt lịch cần giờ tiếp tục hợp lệ.', { resume_at: 'Dùng thời điểm ISO 8601 có múi giờ, ở tương lai và trong vòng 90 ngày.' });
    }
    // RT-0897: an AI session does not park its own work; a self-deferral is due at once (the dispatcher's park keeps its time).
    let dueAt = time;
    if (ctx.actor.kind === 'agent' && !opts.keepClaim && isSelfDeferral(note, id)) {
      const tuning = await loadTuning(ctx.env);
      const due = tuning.self_deferral_due_minutes * 60_000;
      deferred = tuning.self_deferral_guard && time > from + due;
      if (deferred) dueAt = from + due;
    }
    until = new Date(dueAt).toISOString();
    if (deferred) console.info(JSON.stringify({ event: 'scheduled_deferral_clamped', request: requestCode(id), asked: new Date(time).toISOString() }));
  }
  // A question with a few clear answers carries them, so the person waited on answers with one tap. The owner is only
  // ever asked that way: a call without a question to pick from is a wait on someone else, or on the hub.
  const options = on === 'owner' || on === 'partner' ? cleanOptions(input.options) ?? [] : [];
  if (on === 'owner' && options.length === 0) {
    throw invalid('Chờ chủ dự án cần câu hỏi kèm 2–4 phương án chọn nhanh.', {
      options: 'Nêu các lựa chọn chủ dự án bấm được (ví dụ "Duyệt deploy" / "Chưa deploy"). Không có quyết định nào thì đừng chờ chủ dự án: chờ năng lực mới dùng hub, chờ thông tin dùng partner.',
    });
  }
  const blocker = on === 'hub' ? await blockerOf(ctx, id, input.blocked_by ?? '') : null;
  const label = on ? WAITING_LABELS[on as WaitingOn] : '';
  const shown = blocker ? `${note} (năng lực đang xây ở ${blocker.code}: ${blocker.title})` : note;
  const text = deferred
    ? `${shown} (AI không tự hoãn việc: làm tiếp ngay ${resumeText(until)}, RT-0897)`
    : until ? `${shown} (dự kiến tiếp tục ${resumeText(until)})` : shown;
  // Any park lets go of the request (owner, 29/11): a schedule, or a wait on the owner, partner or hub. The session
  // steps away and the request is taken again only when it resumes; a machine lease (iMac) is freed like the cloud's.
  const release = (on === 'scheduled' || isParked(on, until, Date.parse(at))) && !opts.keepClaim;
  const results = await ctx.env.DB.batch([
    ctx.env.DB.prepare('UPDATE requests SET waiting_on = ?, waiting_note = ?, waiting_until = ?, waiting_options = ?, waiting_blocked_by = ?, updated_at = ? WHERE id = ?')
      .bind(on, on ? note : '', until, options.length > 0 ? JSON.stringify(options) : '', blocker?.id ?? null, at, id),
    eventStmt(ctx, id, on ? 'waiting' : 'resumed', on ? `${label}: ${text}` : 'Tiếp tục xử lý', at),
    ...(blocker ? await capabilityTask(ctx, id, blocker.id, note, at) : []),
    // Stepping aside for long frees the files this request declared, so siblings that yielded to it go on (RT-0503).
    ...(isParked(on, until, Date.parse(at)) ? releaseScopeStmts(ctx, id, at) : []),
    // Last, so its result is the batch's last one. 'cloud' is CLOUD_HOLDER (cloudDispatch.ts); machine leases stay.
    ...(release ? [ctx.env.DB.prepare("UPDATE requests SET claimed_by = '', claim_until = '', claim_account = '' WHERE id = ? AND claimed_by <> ''").bind(id)] : []),
  ]);
  if (release && (results.at(-1)?.meta.changes ?? 0) > 0) {
    console.info(JSON.stringify({ event: 'cloud_hold_released', request: requestCode(id), reason: on === 'scheduled' ? 'parked_scheduled' : `parked_${on}`, resume_at: until }));
  }
  notify(ctx, id, on ? `${ctx.actor.name}: ${label}` : `${ctx.actor.name} tiếp tục xử lý`, on ? text : undefined, {
    // The owner is called only when the work waits for their decision; a schedule, a hub wait or a resume calls nobody.
    // A permission ask (`decision`, RT-0864) calls the owner from its own decision card instead: one card, one call.
    callOwner: on === 'owner' && !opts.decision,
    level: opts.decision ? 'routine' : on === 'owner' || on === 'partner' ? 'action' : 'routine',
  });
  if (blocker) raiseBlockerSoon(ctx, blocker.id); // the blocker takes this request's priority at once (RT-0555)
  return getRequest(ctx, id);
}

/** Loads a request whose offered answers are still open and checks the caller is the one to answer them. */
/** Whether this person may answer the wait: the side it waits on, or the owner answering for the requester (RT-0873). */
const answersWait = (ctx: Ctx, waitingOn: unknown): boolean =>
  ctx.actor.kind === waitingOn || (waitingOn === 'partner' && ctx.actor.kind === 'owner');

/**
 * The open question of a request. A typed answer (RT-0873) needs no offered options: any wait on the owner or the
 * requester takes a free reply, which hands the request back to its session; a tap on an option needs the options.
 */
async function openQuestion(ctx: Ctx, id: number, needsOptions = true): Promise<{ options: string[]; intake: boolean; delivered: boolean }> {
  const row = await loadRow(ctx, id);
  const options = parseOptions(row.waiting_options);
  const intake = row.status === 'needs_info';
  // RT-1521: the hub's one-tap acceptance question waits on the owner while the request stays delivered.
  const delivered = row.status === 'delivered' && row.waiting_on === 'owner' && options.length > 0;
  const waitsOnPerson = row.status === 'in_progress' && (row.waiting_on === 'owner' || row.waiting_on === 'partner');
  if (!delivered && ((row.status !== 'in_progress' && !intake) || (needsOptions ? options.length === 0 : !intake && !waitsOnPerson))) {
    throw new AppError(409, 'WRONG_STATUS', 'Câu hỏi này đã được trả lời hoặc không còn chờ.');
  }
  // At intake (RT-0159) the AI pre-review asked the requester: the tap is their answer and sends the request back
  // ("resubmit" checks who may do that).
  if (!intake && !answersWait(ctx, row.waiting_on)) throw forbidden();
  return { options, intake, delivered };
}

/**
 * The owner's answer to the hub's acceptance question (RT-1521, ADR 0161): accept closes it now in the owner's name, each
 * line still not met waived with the tap as the reason; reopen sends it back to the team; anything else (look myself, a
 * typed answer) is kept as a comment and the request stays delivered, not asked again for this delivery.
 */
async function answerDelivered(ctx: Ctx, id: number, answer: string): Promise<RequestDetail> {
  const reason = `Chủ dự án chọn "${answer}" trên câu hỏi nghiệm thu một chạm của AI hub.`;
  if (answer === SELF_ACCEPT_OPTIONS[0]) {
    const waivers = (await currentCheck(ctx.env, id)).failing.map((f) => ({ line: f.line, reason }));
    return act(ctx, id, 'accept', { note: reason, waivers, waiver_reason: reason, partner_confirmation: reason });
  }
  if (answer === SELF_ACCEPT_OPTIONS[1]) return act(ctx, id, 'reopen', { note: `${reason} Nhóm làm bổ sung các phần câu hỏi đã liệt kê.` });
  await ctx.env.DB.prepare("UPDATE requests SET waiting_on = '', waiting_note = '', waiting_options = '' WHERE id = ? AND status = 'delivered'").bind(id).run();
  return addComment(ctx, id, { body: answer.startsWith(ANSWER_PREFIX) ? answer : `Chọn: ${answer}` });
}

const reply = (ctx: Ctx, id: number, intake: boolean, body: string, attachmentIds?: string[]): Promise<RequestDetail> =>
  intake ? act(ctx, id, 'resubmit', { note: body, attachment_ids: attachmentIds }) : addComment(ctx, id, { body, attachment_ids: attachmentIds });

/** One tap on an offered answer: recorded as that person's reply, which hands the request back to its session. */
export async function answerOption(ctx: Ctx, id: number, index: unknown, attachmentIds?: string[]): Promise<RequestDetail> {
  const { options, intake, delivered } = await openQuestion(ctx, id);
  const choice = typeof index === 'number' && Number.isInteger(index) ? options[index] : undefined;
  if (choice === undefined) throw invalid('Phương án không hợp lệ.', { index: 'Chọn một trong các phương án được đưa ra.' });
  if (delivered) return answerDelivered(ctx, id, choice);
  return reply(ctx, id, intake, `Chọn: ${choice}`, attachmentIds);
}

/** Several offered answers at once, from a multi-select decision card (RT-0864); same checks as answerOption. */
export async function answerChoices(ctx: Ctx, id: number, indexes: unknown): Promise<RequestDetail> {
  const { options, intake } = await openQuestion(ctx, id);
  const picked = Array.isArray(indexes) ? [...new Set(indexes)] : [];
  const choices = picked.map((index) => (typeof index === 'number' && Number.isInteger(index) ? options[index] : undefined));
  if (choices.length === 0 || choices.some((choice) => choice === undefined)) {
    throw invalid('Phương án không hợp lệ.', { index: 'Chọn trong các phương án được đưa ra.' });
  }
  return reply(ctx, id, intake, `Chọn: ${choices.join('; ')}`);
}

const ANSWER_PREFIX = 'Trả lời: ';
export const MAX_ANSWER_TEXT = 5000 - ANSWER_PREFIX.length;

/** "Other": an answer typed instead of picking an option (RT-0553); same checks and effect as answerOption. */
export async function answerText(ctx: Ctx, id: number, text: unknown, attachmentIds?: string[]): Promise<RequestDetail> {
  const typed = typeof text === 'string' ? text.trim() : '';
  if (typed.length < 1) throw invalid('Nhập câu trả lời.', { text: 'Nhập câu trả lời.' });
  if (typed.length > MAX_ANSWER_TEXT) throw invalid(`Câu trả lời tối đa ${MAX_ANSWER_TEXT} ký tự.`, { text: `Tối đa ${MAX_ANSWER_TEXT} ký tự.` });
  const { intake, delivered } = await openQuestion(ctx, id, false);
  if (delivered) return answerDelivered(ctx, id, `${ANSWER_PREFIX}${typed}`);
  return reply(ctx, id, intake, `${ANSWER_PREFIX}${typed}`, attachmentIds);
}

export interface HandoffInput { done?: string; remaining?: string; blockers?: string }

/**
 * What a session leaves before it stops with work unfinished, so the next one continues instead of starting over.
 * Kept on the request for the team only; each save replaces the last.
 */
export async function saveHandoff(ctx: Ctx, id: number, input: HandoffInput): Promise<RequestDetail> {
  if (!isStaff(ctx)) throw forbidden();
  const row = await loadRow(ctx, id);
  if (row.status !== 'in_progress') {
    throw new AppError(409, 'WRONG_STATUS', `Chỉ ghi chú bàn giao khi yêu cầu ở trạng thái "${STATUS_LABELS.in_progress}".`);
  }
  const done = (input.done ?? '').trim();
  const remaining = (input.remaining ?? '').trim();
  const blockers = (input.blockers ?? '').trim();
  if (remaining.length < 10) throw invalid('Cần ghi phần còn lại.', { remaining: 'Nêu việc còn phải làm và bắt đầu từ đâu (ít nhất 10 ký tự).' });
  const note = [`Đã xong: ${done || 'chưa có'}`, `Còn lại: ${remaining}`, ...(blockers ? [`Vướng: ${blockers}`] : [])].join('\n');
  if (note.length > 4000) throw invalid('Ghi chú bàn giao tối đa 4000 ký tự.', { remaining: 'Rút gọn lại.' });
  const at = nowIso();
  await ctx.env.DB.batch([
    // updated_at is left alone on purpose: a note written while stopping is not progress on the request.
    ctx.env.DB.prepare('UPDATE requests SET handoff_note = ?, handoff_at = ? WHERE id = ?').bind(note, at, id),
    // Not guarded: the guard matches on updated_at, which this write leaves alone, so a guarded event was never stored.
    eventStmt(ctx, id, 'handoff', 'Đã ghi chú bàn giao cho phiên làm tiếp', at),
  ]);
  return getRequest(ctx, id);
}
