import type { Env } from '../env';
import { needsPhysicalMachine } from './cloudPrep';
import { DISPATCH_NOTE } from './cloudDispatch';

/**
 * Work the cloud has already said only the iMac can do must stop going back to the cloud (owner 2026-11-24, RT-1062:
 * RT-1027 went to five cloud sessions in a row, each ending "iMac thực hiện", while requires_imac stayed 0).
 *  - Content: the latest waiting note, handoff note or AI decision names the iMac as the one to act; the hub marks the
 *    request "bắt buộc iMac" (imac_pref = 3). The cloud cannot do it either way, so this mark is not taken off when the
 *    iMac goes quiet (RT-1056 only gives back imac_pref = 1).
 *  RT-1072: only when the text also names physical work (needsPhysicalMachine); the loop rule is gone.
 * A mark the owner took off by hand (imac_pref = 2) is never put back.
 */
export const IMAC_NEEDED_PREF = 3;
const ACTOR = 'AI hub';

/** Phrases naming the iMac as the one who must act; checked after the negations below. */
const NEEDS_IMAC = [
  /(cần|chờ|giao(\s+cho)?|để|bắt buộc|phải\s+(làm|chạy|dùng)?\s*(trên|từ|ở|bằng)?)\s+(máy\s+|phiên\s+)?imac/i,
  /imac\s*(thực hiện|làm|xử lý|cấp|mint|deploy|triển khai|chạy|xác minh|ký)/i,
  /imac\s*:/i,
  /\b(needs?|requires?|from|on|via)\s+(an?\s+|the\s+)?imac/i,
  /\bimac\s+(only|must|should|has to)\b/i,
];
const NOT_IMAC = [/(không|chẳng|no|not|without|never)\s+(cần\s+|need(s)?\s+)?(the\s+|an?\s+)?(máy\s+)?imac/i, /imac\s+(không cần|not needed)/i];

/** True when the text asks the iMac to act and does not say the opposite. */
export function namesImacAsActor(text: string | null | undefined): boolean {
  if (!text || !/imac/i.test(text)) return false;
  if (NOT_IMAC.some((re) => re.test(text))) return false;
  // RT-1072: naming the iMac is not enough; the text must also name work only a real machine does.
  return NEEDS_IMAC.some((re) => re.test(text)) && needsPhysicalMachine(text);
}

interface Candidate {
  id: number; waiting_note: string; waiting_at: string | null; handoff_note: string; handoff_at: string;
  decision: string | null; decision_at: string | null;
}

/**
 * Marks work whose latest word says the iMac must do it; runs whatever the iMac's state. Only the newest of the waiting
 * note, the handoff and the last decision counts, so an old "deploy from the iMac" that was since done does not stick.
 * A request parked on another request (blocked_by) is left alone: it resumes when the blocker is done.
 */
export async function markImacNeeded(env: Env, at: string): Promise<number[]> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, COALESCE(r.waiting_note, '') AS waiting_note, COALESCE(r.handoff_note, '') AS handoff_note,
       COALESCE(r.handoff_at, '') AS handoff_at,
       (SELECT MAX(w.created_at) FROM events w WHERE w.request_id = r.id AND w.kind = 'waiting') AS waiting_at,
       (SELECT e.detail FROM events e WHERE e.request_id = r.id AND e.kind = 'decision' ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS decision,
       (SELECT MAX(e.created_at) FROM events e WHERE e.request_id = r.id AND e.kind = 'decision') AS decision_at
       FROM requests r
      WHERE r.status IN ('approved', 'in_progress') AND r.requires_imac = 0 AND r.imac_pref = 0
        AND r.waiting_blocked_by IS NULL
        AND (r.waiting_note LIKE '%imac%' OR r.handoff_note LIKE '%imac%'
          OR EXISTS (SELECT 1 FROM events d WHERE d.request_id = r.id AND d.kind = 'decision' AND d.detail LIKE '%imac%'))
      LIMIT 200`,
  ).all<Candidate>();
  const hits = results.filter((r) => namesImacAsActor(latestWord(r)));
  const ids: number[] = [];
  for (const hit of hits) {
    const done = await env.DB.prepare(
      'UPDATE requests SET requires_imac = 1, imac_pref = ?2, updated_at = ?3 WHERE id = ?1 AND requires_imac = 0 AND imac_pref = 0',
    ).bind(hit.id, IMAC_NEEDED_PREF, at).run();
    if (done.meta.changes) ids.push(hit.id);
  }
  await log(env, ids, 'imac_needed', 'Ghi chú mới nhất nêu việc phải làm trên iMac: hub gắn bắt buộc iMac, không giao lại cho cloud (RT-1062)', at);
  return ids;
}

/** The newest of the request's own statements about what is left. */
export function latestWord(r: Candidate): string {
  // The dispatcher's own parking note ("a cloud session is working") is not the session's word.
  const waiting = r.waiting_note.startsWith(DISPATCH_NOTE) ? '' : r.waiting_note;
  const said: Array<[string, string]> = [
    [waiting, waiting ? r.waiting_at ?? '' : ''],
    [remaining(r.handoff_note), r.handoff_note ? r.handoff_at : ''],
    [r.decision ?? '', r.decision_at ?? ''],
  ];
  const known = said.filter(([text]) => text);
  if (known.length === 0) return '';
  return known.reduce((a, b) => (b[1] > a[1] ? b : a))[0];
}

/** The "còn lại / vướng" part of a handoff; what is already done may mention the iMac without asking it to act. */
function remaining(note: string): string {
  const cut = note.search(/\n?(Còn lại|Remaining)\s*:/i);
  return cut >= 0 ? note.slice(cut) : note;
}

async function log(env: Env, ids: number[], kind: string, detail: string, at: string): Promise<void> {
  if (ids.length === 0) return;
  await env.DB.batch(ids.map((id) => env.DB.prepare(
    "INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, 'agent', ?, ?, ?)",
  ).bind(id, ACTOR, kind, detail, at)));
  console.log(JSON.stringify({ event: kind, ids }));
}
