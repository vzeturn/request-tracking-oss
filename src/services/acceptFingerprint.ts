import { ACCEPTOR } from './aiLoop';
import type { Env } from '../env';

type Row = Record<string, unknown>;

/** The request fields an acceptance check reads (not `delivered_at`: a redelivery with the same content hashes the same). */
const FIELDS = [
  'title', 'description', 'expected_behavior', 'acceptance_criteria', 'solution', 'result', 'verification', 'partner_check', 'test_report',
] as const;

/**
 * SHA-256 of what an acceptance check reads (ADR 0068): the delivery fields, the visible attachments and the visible
 * comments. What the checker itself wrote is left out (its table comments, its send-back note, its evidence files), so
 * running a check never changes the next check's fingerprint. `deliver` writes no automatic comment: a note on
 * delivery is the team's own comment and counts as a change.
 */
/**
 * The test report without its run time: a session that re-runs the same tests before each delivery reports the same
 * command and counts, and that must not count as new evidence.
 */
function stableTestReport(value: unknown): unknown {
  if (typeof value !== 'string' || !value.trim()) return value ?? null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return value;
    const { ran_at: _ranAt, ...rest } = parsed as Record<string, unknown>;
    return rest;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'accept_fingerprint_report_unreadable', error: String(error) }));
    return value;
  }
}

export async function evidenceFingerprint(env: Env, request: Row): Promise<string> {
  const [files, comments] = await Promise.all([
    env.DB.prepare(
      `SELECT a.id, a.filename, a.content_type, a.size FROM attachments a LEFT JOIN comments c ON c.id = a.comment_id
       WHERE a.request_id = ? AND a.draft = 0 AND COALESCE(c.internal, 0) = 0 AND a.uploaded_by <> ? ORDER BY a.created_at, a.id`,
    ).bind(request.id, ACCEPTOR.id).all<Row>(),
    // The checker writes as ACCEPTOR (kind owner): match name and kind so a person who happens to share the name still counts.
    env.DB.prepare("SELECT id, body FROM comments WHERE request_id = ? AND internal = 0 AND NOT (author = ? AND author_kind = ?) ORDER BY id")
      .bind(request.id, ACCEPTOR.name, ACCEPTOR.kind).all<Row>(),
  ]);
  const canonical = JSON.stringify({
    fields: FIELDS.map((f) => [f, f === 'test_report' ? stableTestReport(request[f]) : request[f] ?? null]),
    files: files.results.map((f) => [f.id, f.filename, f.content_type, f.size]),
    comments: comments.results.map((c) => [c.id, c.body]),
    // Evidence per criterion (RT-0396) only when there is some, so fingerprints of older deliveries stay as they were.
    ...(typeof request.evidence_items === 'string' && request.evidence_items ? { evidence: request.evidence_items } : {}),
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
