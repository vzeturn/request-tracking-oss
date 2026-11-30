import type { Actor, Env } from '../env';
import {
  AI_PASS_EVENT, AUTO_ACCEPT_DAYS, AUTO_ACCEPT_NOTICE_HOURS, AUTO_ACCEPT_PASS_HOURS, resumeText, type AutoEvidenceDto, type AutoEvidenceItem,
} from '../shared';
import type { Ctx } from './context';
import { eventStmt } from './context';
import { systemAcceptBlock } from './acceptGate';
import { collectEvidence, EVIDENCE_ACCEPT_KEY, EVIDENCE_LABEL, evidenceSummary } from './autoEvidence';
import { getSetting } from './settings';
import { notify } from './notify';
import { act } from './workflow';

/** The scheduler acts as the owner (who may accept), under a name that says it was the rule, not a person. */
const RULE: Actor = { kind: 'owner', id: 'system:auto-accept', name: 'Hệ thống (tự nghiệm thu)', source: 'web' };
export const NOTICE_EVENT = 'auto_accept_notice';
/** RT-1440: logged after a request was accepted because its gathered evidence was complete. */
export const EVIDENCE_ACCEPT_EVENT = 'auto_accept_evidence';

const HOUR_MS = 3_600_000;

interface Candidate {
  id: number; anchor: string; noticed_at: string | null; passed_at: string | null; partner_check: string | null;
  /** The requester's side wrote after the delivery: a person is engaged, so complete evidence does not close it for them. */
  partner_reply: string | null;
}

/**
 * blocked: left for a person because a partner_check waits or the current AI check has open lines (RT-1418, RT-1419).
 * evidence_accepted: accepted at once because the gathered evidence was complete (RT-1440, part of accepted);
 * evidence_failed: gathering the evidence failed (logged), the request went on by the time rule.
 */
export interface AutoAcceptRun { noticed: number; accepted: number; failed: number; blocked: number; evidence_accepted: number; evidence_failed: number }

/** The accept note of an evidence acceptance: every gathered item that counted, then how to reopen. */
function evidenceNote(items: AutoEvidenceItem[]): string {
  const lines = items.filter((i) => i.state === 'ok').map((i) => `- ${EVIDENCE_LABEL[i.key]}: ${i.detail}`);
  return `Tự nghiệm thu theo bằng chứng hệ thống tự thu (đủ mọi mục cần có):\n${lines.join('\n')}\n` +
    'Nếu kết quả chưa đạt, bấm "Mở lại để bổ sung" và ghi rõ điểm chưa đạt.';
}

/**
 * Deliveries that wait for acceptance with no reply: the requester is reminded a day before, then the request is
 * accepted on its own AUTO_ACCEPT_DAYS after the delivery or the last message (ADR 0015). A request the team itself
 * is holding (waiting on the owner) is left alone. Accepted requests can still be reopened by the partner.
 * RT-1440 (ADR 0154): each round also gathers the evidence of every waiting delivery; when it is complete, no gate holds
 * the request and the requester has not written since the delivery, the request is accepted at once.
 */
export async function runAutoAccept(env: Env, now: number): Promise<AutoAcceptRun> {
  const run: AutoAcceptRun = { noticed: 0, accepted: 0, failed: 0, blocked: 0, evidence_accepted: 0, evidence_failed: 0 };
  if (env.AUTO_ACCEPT_OFF === '1') return run;
  const { results } = await env.DB.prepare(
    `SELECT r.id,
            MAX(r.delivered_at, COALESCE((SELECT MAX(c.created_at) FROM comments c WHERE c.request_id = r.id AND c.internal = 0), '')) AS anchor,
            (SELECT MAX(e.created_at) FROM events e WHERE e.request_id = r.id AND e.kind = ? AND e.created_at >= r.delivered_at) AS noticed_at,
            (SELECT MAX(e.created_at) FROM events e WHERE e.request_id = r.id AND e.kind = ? AND e.created_at >= r.delivered_at) AS passed_at,
            r.partner_check,
            (SELECT MAX(c.created_at) FROM comments c WHERE c.request_id = r.id AND c.internal = 0 AND c.author_kind = 'partner'
                AND c.created_at > r.delivered_at) AS partner_reply
       FROM requests r
      WHERE r.status = 'delivered' AND r.delivered_at IS NOT NULL AND r.waiting_on <> 'owner'`,
  ).bind(NOTICE_EVENT, AI_PASS_EVENT).all<Candidate>();
  const pending: Promise<unknown>[] = [];
  const ctx: Ctx = { env, actor: RULE, defer: (work) => { pending.push(work); } };
  const fullMs = AUTO_ACCEPT_DAYS * 24 * HOUR_MS;
  // A delivery the AI acceptance check found met waits less (ADR 0029), still after the usual reminder.
  const passHours = Number(env.AUTO_ACCEPT_PASS_HOURS) > 0 ? Number(env.AUTO_ACCEPT_PASS_HOURS) : AUTO_ACCEPT_PASS_HOURS;
  const noticeMs = AUTO_ACCEPT_NOTICE_HOURS * HOUR_MS;
  const evidenceOn = (await getSetting(env, EVIDENCE_ACCEPT_KEY)).trim().toLowerCase() !== 'off';
  for (const row of results) {
    let evidence: AutoEvidenceDto | null = null;
    try {
      evidence = await collectEvidence(env, row.id, now);
    } catch (error) {
      // The time rule below still applies; the evidence is gathered again next round.
      run.evidence_failed += 1;
      console.error(JSON.stringify({ event: 'auto_evidence_failed', request: row.id, error: String(error) }));
    }
    const passed = row.passed_at !== null;
    const deadlineMs = passed ? Math.min(fullMs, passHours * HOUR_MS) : fullMs;
    // Never closed without a warning: a request already overdue (or replied to after the reminder) is reminded first,
    // and closes no sooner than a full notice period after that reminder.
    const quietDue = Date.parse(row.anchor) + deadlineMs;
    const noticedAt = row.noticed_at && row.noticed_at >= row.anchor ? Date.parse(row.noticed_at) : null;
    try {
      // Neither reminded nor accepted: "will close on its own" would not be true.
      const block = await systemAcceptBlock(env, row.id, row.partner_check);
      if (block) {
        run.blocked += 1;
        console.info(JSON.stringify({ event: 'auto_accept_blocked', request: row.id, reason: block }));
        continue;
      }
      if (evidenceOn && evidence?.complete && !row.partner_reply) {
        await act(ctx, row.id, 'accept', { note: evidenceNote(evidence.items) });
        await eventStmt(ctx, row.id, EVIDENCE_ACCEPT_EVENT, evidenceSummary(evidence.items), new Date(now).toISOString()).run();
        run.accepted += 1;
        run.evidence_accepted += 1;
        continue;
      }
      if (noticedAt !== null && now >= Math.max(quietDue, noticedAt + noticeMs)) {
        await act(ctx, row.id, 'accept', {
          note: passed
            ? `Tự nghiệm thu: trợ lý AI đã kiểm tra đạt và không có phản hồi trong ${passHours} giờ. Nếu kết quả chưa đạt, bấm "Mở lại để bổ sung" và ghi rõ điểm chưa đạt.`
            : `Tự nghiệm thu: không có phản hồi trong ${AUTO_ACCEPT_DAYS} ngày sau bàn giao. Nếu kết quả chưa đạt, bấm "Mở lại để bổ sung" và ghi rõ điểm chưa đạt.`,
        });
        run.accepted += 1;
      } else if (noticedAt === null && now >= quietDue - noticeMs) {
        const due = new Date(Math.max(quietDue, now + noticeMs)).toISOString();
        const at = new Date(now).toISOString();
        await eventStmt(ctx, row.id, NOTICE_EVENT, `Sẽ tự nghiệm thu lúc ${resumeText(due)} nếu chưa có phản hồi`, at).run();
        notify(
          ctx, row.id, `Nhắc nghiệm thu: yêu cầu sẽ tự nghiệm thu lúc ${resumeText(due)}`,
          'Kết quả đã bàn giao và chưa có phản hồi. Nếu đã đạt, bấm "Nghiệm thu"; nếu chưa đạt, bấm "Chưa đạt, làm lại" hoặc trả lời trong Dòng thời gian — mọi phản hồi sẽ tính lại thời hạn.',
          { level: 'action' },
        );
        run.noticed += 1;
      }
    } catch (error) {
      run.failed += 1;
      console.error(JSON.stringify({ event: 'auto_accept_failed', request: row.id, error: String(error) }));
    }
  }
  await Promise.allSettled(pending);
  if (run.noticed || run.accepted || run.failed || run.blocked || run.evidence_failed) console.info(JSON.stringify({ event: 'auto_accept', ...run }));
  return run;
}
