import { invalid, type Env } from '../env';
import { getSetting } from './settings';

/**
 * RT-1352: the evidence gate of a deliver. A change, feature or bug carries source code, so its delivery must hold the
 * test command and result (`tests`) or a reason the tests do not apply (`no_tests_reason`). A verification that
 * repeats another delivery of the last 24 hours almost word for word is flagged, never refused.
 * RT-1574: a report that ran nothing (passed + failed = 0) counts as no report. The hub runs it as "refuse" (runtime setting).
 * Setting `deliver_test_gate`: "refuse" (reject the deliver), "flag" (default: deliver goes through and an event
 * `deliver_missing_evidence` is logged) or "off". Setting `deliver_dup_similarity` (default 0.8) is the threshold.
 */
export const TEST_GATE_KEY = 'deliver_test_gate';
export const DUP_SIMILARITY_KEY = 'deliver_dup_similarity';
export const DEFAULT_SIMILARITY = 0.8;
export const DUP_WINDOW_MS = 24 * 3_600_000;
const CODE_TYPES = ['change', 'feature', 'bug'];
const REASON_MIN = 10;
const MIN_WORDS = 6; // shorter texts are too small to call a copy

export type TestGateMode = 'off' | 'flag' | 'refuse';
export interface GateEvent { kind: string; detail: string }

export const gateMode = (value: string): TestGateMode => {
  const v = value.trim().toLowerCase();
  return v === 'off' || v === 'refuse' ? v : 'flag';
};

const words = (text: string): Set<string> => new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));

/** Jaccard similarity of the word sets, 0..1; 0 when either text is too short to compare. */
export function similarity(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (x.size < MIN_WORDS || y.size < MIN_WORDS) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared += 1;
  return shared / (x.size + y.size - shared);
}

export function threshold(value: string): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : DEFAULT_SIMILARITY;
}

/** A report that ran no test (passed and failed both 0) proves nothing: it is treated as absent. */
export const ranTests = (tests: unknown): boolean => {
  const t = tests as { passed?: number; failed?: number } | null | undefined;
  return !!t && (Number(t.passed) || 0) + (Number(t.failed) || 0) > 0;
};

/**
 * RT-1574: evidence kept outside the delivery (a PR, commit, another request's comment) must name where, as an RT code,
 * a PR number or a commit SHA; the acceptance assistant can only look up what is cited. Flag-only: logs `deliver_uncited_evidence`.
 */
const OUTSIDE_EVIDENCE = /(ngoài bàn giao|bằng chứng (ở|nằm ở|ghi (ở|trong))|trong (commit|pr|bình luận|yêu cầu khác)|evidence (is |lives )?(in|on)|see (the )?(pr|commit|comment))/i;
const CITATION = /\bRT-\d{3,}\b|\bPR\s*#?\d+\b|#\d{2,}\b|\b[0-9a-f]{7,40}\b/i;
export const citesOutsideEvidence = (verification: string): boolean => !OUTSIDE_EVIDENCE.test(verification) || CITATION.test(verification);

export interface GateInput { type: string; tests: unknown; noTestsReason: string; verification: string }

/** Throws INVALID when the gate refuses; otherwise returns the events (flags) to record with the delivery. */
export async function deliverEvidenceGate(env: Env, id: number, input: GateInput, nowMs: number): Promise<GateEvent[]> {
  const events: GateEvent[] = [];
  const mode = gateMode(await getSetting(env, TEST_GATE_KEY));
  const reason = input.noTestsReason.trim();
  if (mode !== 'off' && CODE_TYPES.includes(input.type) && !ranTests(input.tests)) {
    if (reason.length < REASON_MIN) {
      if (mode === 'refuse') {
        throw invalid('Bàn giao mã nguồn cần kết quả kiểm thử (tests: lệnh + kết quả) hoặc lý do không áp dụng (no_tests_reason).', {
          tests: 'Lệnh kiểm thử đã chạy và kết quả.', no_tests_reason: 'Hoặc lý do không có kiểm thử (ít nhất 10 ký tự).',
        });
      }
      events.push({ kind: 'deliver_missing_evidence', detail: 'missing_evidence: no tests and no no_tests_reason on a ' + input.type });
    } else {
      events.push({ kind: 'deliver_no_tests_reason', detail: reason.slice(0, 500) });
    }
  }
  if (mode !== 'off' && !citesOutsideEvidence(input.verification)) {
    events.push({ kind: 'deliver_uncited_evidence', detail: 'verification points at evidence outside the delivery without an RT code, PR number or commit SHA' });
  }
  const dup = await findDuplicate(env, id, input.verification, nowMs);
  if (dup) events.push({ kind: 'deliver_duplicate_verification', detail: `verification is ${Math.round(dup.score * 100)}% similar to RT-${String(dup.id).padStart(4, '0')} delivered in the last 24h` });
  return events;
}

async function findDuplicate(env: Env, id: number, verification: string, nowMs: number): Promise<{ id: number; score: number } | null> {
  if (!verification.trim()) return null;
  const limit = threshold(await getSetting(env, DUP_SIMILARITY_KEY));
  const since = new Date(nowMs - DUP_WINDOW_MS).toISOString();
  const rows = await env.DB.prepare(
    "SELECT id, verification FROM requests WHERE id <> ? AND delivered_at >= ? AND verification <> ''",
  ).bind(id, since).all<{ id: number; verification: string }>();
  let best: { id: number; score: number } | null = null;
  for (const row of rows.results) {
    const score = similarity(verification, row.verification);
    if (score > limit && (!best || score > best.score)) best = { id: row.id, score };
  }
  return best;
}
