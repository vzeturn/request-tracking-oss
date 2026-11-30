import { csv, type Actor, type Env } from '../env';
import { STATUS_LABELS, nextStatus, type Status } from '../shared';
import { eventStmt, type Ctx } from './context';
import { notify } from './notify';

const SWEEPER: Actor = { kind: 'owner', id: 'system:needs-info-sweep', name: 'Hệ thống (rà yêu cầu chờ bổ sung)', source: 'web' };
export const SWEEP_EVENT = 'needs_info_sweep';

/**
 * RT-0553: a request parked in "needs_info" that nobody will ever resubmit. The owner sometimes answers a session's
 * question with "request info" (RT-0527); on work only the owner side can answer, that parks the request for good. The
 * workflow now takes such a note as a reply (see ownerAnswersItself), and this sweep repairs the ones already parked or
 * answered by a plain comment instead of "resubmit".
 */


/**
 * Names of the hub's own owner-kind actors (pre-review, auto-approve, auto-accept…). Comments and events store only the
 * author's name, so this is how the sweep tells them from a person. test/needsInfoSweep.test.ts scans src/ and fails when
 * an owner-kind hub actor is defined without being listed here.
 */
export const HUB_OWNER_ACTOR_NAMES: readonly string[] = [
  'Trợ lý AI (sơ duyệt)', // triage.ts REVIEWER
  'Trợ lý AI (gộp trùng)', // triage.ts MERGER
  'Trợ lý AI (nghiệm thu)', // aiLoop.ts ACCEPTOR
  'Trợ lý AI (xếp lịch)', // slipNotice.ts SCHEDULER
  'Trợ lý AI (khẩn cấp)', // autoApprove.ts RESPONDER
  'Trợ lý AI (tự duyệt)', // autoApprove.ts APPROVER
  'Hệ thống (tự nghiệm thu)', // autoAccept.ts RULE
  'Hệ thống (quét nghiệm thu)', // acceptSweep.ts RULE
  'Hệ thống (bằng chứng tự thu)', // autoEvidence.ts COLLECTOR
  'AI hub (tự nghiệm thu)', // selfAccept.ts ACTOR (RT-1521)
  'AI hub (chọn thay chủ dự án)', // waitingOwnerSweep.ts ACTOR (RT-1527)
  'AI hub (theo dõi sau nghiệm thu)', // proxyWatch.ts ACTOR (RT-1598)
  'AI hub (triển khai và bàn giao)', // hubShip.ts HUB_SHIP_ACTOR (RT-1621)
  'Trợ lý kiểm tra (AI)', // mcp/inspectDocuments.ts INSPECTOR
  SWEEPER.name,
];
const isHubName = (name: string | null): boolean => HUB_OWNER_ACTOR_NAMES.includes(name ?? '');
const MACHINE_ID = /^(ai:|system:|inspect$)/;

/** A person acting as the owner, not one of the hub's own owner-kind actors. */
export const isPersonOwner = (actor: Actor): boolean => actor.kind === 'owner' && !MACHINE_ID.test(actor.id);

/** Requests filed by the owner side: nobody but the owner could ever answer a question asked on them. */
export async function isOwnerSideRequester(env: Env, requester: unknown): Promise<boolean> {
  const email = String(requester ?? '').toLowerCase();
  if (email === 'owner-direct' || email.startsWith('system:') || email.startsWith('ai:')) return true;
  if (csv(env.OWNER_EMAILS).map((entry) => entry.toLowerCase()).includes(email)) return true;
  const user = await env.DB.prepare('SELECT role FROM users WHERE lower(email) = ?').bind(email).first<{ role: string }>();
  return user?.role === 'owner';
}

/**
 * The owner's "request info" is really a reply when only the owner side could answer it, or when the session is waiting
 * on a person with options (the owner is answering that question). Everything else stays a real question.
 */
export async function ownerAnswersItself(ctx: Ctx, row: Record<string, unknown>): Promise<boolean> {
  if (!isPersonOwner(ctx.actor)) return false;
  if (await isOwnerSideRequester(ctx.env, row.requester_email)) return true;
  // On a partner's request only a question put to the owner is answered this way; asking the partner stays a question.
  return row.status === 'in_progress' && row.waiting_on === 'owner' && String(row.waiting_options ?? '') !== '';
}

interface Candidate {
  id: number; requester_email: string; resume_status: Status | null; updated_at: string;
  asker: string | null; asker_kind: string | null; question_id: number | null;
}

interface Reply { author: string; body: string }

export interface NeedsInfoSweepRun { checked: number; resumed: number; failed: number }

const clip = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
};

/**
 * The first reply after the last question from the side that answers it: on a partner's request only the partner side
 * (a partner sees only its own organisation's requests), so an owner's nudge does not count; on owner-side work a
 * person acting as owner.
 */
async function replyAfter(env: Env, candidate: Candidate, ownerSide: boolean): Promise<Reply | null> {
  const { results } = await env.DB.prepare(
    `SELECT author, author_kind, body FROM comments
      WHERE request_id = ? AND id > ? AND internal = 0 AND kind <> 'question' AND author_kind = ?
      ORDER BY id`,
  ).bind(candidate.id, candidate.question_id ?? 0, ownerSide ? 'owner' : 'partner').all<{ author: string; author_kind: string; body: string }>();
  const reply = results.find((item) => item.author_kind === 'partner' || !isHubName(item.author));
  return reply ? { author: reply.author, body: reply.body } : null;
}

/** Why the request may go on, or null to leave it for its requester. */
async function reasonToResume(env: Env, candidate: Candidate): Promise<string | null> {
  if (candidate.question_id === null) return null; // no question on record: nothing to judge by
  const ownerSide = await isOwnerSideRequester(env, candidate.requester_email);
  const reply = await replyAfter(env, candidate, ownerSide);
  if (reply) return `${reply.author} đã trả lời: "${clip(reply.body)}"`;
  const ownerAsked = candidate.asker_kind === 'owner' && !isHubName(candidate.asker);
  if (ownerAsked && ownerSide) {
    return `chủ dự án hỏi trên việc chỉ phía chủ dự án trả lời được, ghi nhận nội dung đó là câu trả lời`;
  }
  return null;
}

/**
 * Every needs_info request whose answer is already there goes on exactly like "resubmit" would (back to the status it
 * had, or submitted). Idempotent: a resumed request is no longer needs_info, and the update is guarded by the row read.
 */
export async function runNeedsInfoSweep(env: Env): Promise<NeedsInfoSweepRun> {
  const run: NeedsInfoSweepRun = { checked: 0, resumed: 0, failed: 0 };
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.requester_email, r.resume_status, r.updated_at, q.author AS asker, q.author_kind AS asker_kind, q.id AS question_id
       FROM requests r
       LEFT JOIN comments q ON q.id = (SELECT MAX(id) FROM comments WHERE request_id = r.id AND kind = 'question')
      WHERE r.status = 'needs_info'`,
  ).all<Candidate>();
  const pending: Promise<unknown>[] = [];
  const ctx: Ctx = { env, actor: SWEEPER, defer: (work) => { pending.push(work); } };
  for (const candidate of results) {
    run.checked += 1;
    try {
      const reason = await reasonToResume(env, candidate);
      if (!reason) continue;
      if (await resume(ctx, candidate, reason)) run.resumed += 1;
    } catch (error) {
      run.failed += 1;
      console.error(JSON.stringify({ event: 'needs_info_sweep_failed', request: candidate.id, error: String(error) }));
    }
  }
  await Promise.allSettled(pending);
  console.log(JSON.stringify({ event: 'needs_info_sweep', ...run }));
  return run;
}

async function resume(ctx: Ctx, candidate: Candidate, reason: string): Promise<boolean> {
  const to = nextStatus('resubmit', candidate.resume_status, 'needs_info');
  const at = new Date().toISOString();
  const db = ctx.env.DB;
  const detail = `${STATUS_LABELS.needs_info} → ${STATUS_LABELS[to]} (hệ thống rà yêu cầu chờ bổ sung: ${reason})`;
  const results = await db.batch([
    db.prepare(
      `UPDATE requests SET status = ?, resume_status = NULL, updated_at = ?, waiting_on = '', waiting_note = '', waiting_until = '',
         waiting_options = '', waiting_blocked_by = NULL
       WHERE id = ? AND status = 'needs_info' AND updated_at = ?`,
    ).bind(to, at, candidate.id, candidate.updated_at),
    eventStmt(ctx, candidate.id, SWEEP_EVENT, detail, at, true),
  ]);
  if ((results[0]?.meta.changes ?? 0) === 0) return false; // someone moved it meanwhile
  notify(ctx, candidate.id, `${SWEEPER.name}: ${STATUS_LABELS.needs_info} → ${STATUS_LABELS[to]}`, detail, { level: 'action' });
  return true;
}
