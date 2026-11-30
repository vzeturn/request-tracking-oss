import type { Env } from '../env';
import type { ToolCall } from '../ai/opsAgent';

/**
 * Evidence files (ADR 0029): what the hub's AI looked at when it delivered or checked a delivery, kept as a Markdown
 * attachment of the request. Secrets never reach the file: the console key is cut out by value, and anything shaped
 * like a key, token or password is masked.
 */

const MAX_FILES_PER_REQUEST = 60;
const EXCERPT = 800;
const HIDDEN = '[đã ẩn]';

const SECRET_SHAPES: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${HIDDEN}`],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, HIDDEN],
  [/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization|mcp[_-]?token)("?\s*[:=]\s*"?)[^\s",}]+/gi, `$1$2${HIDDEN}`],
  [/\b[A-Fa-f0-9]{40,}\b/g, HIDDEN],
  [/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g, HIDDEN],
  // Long mixed-case token-like runs (API keys, base64 keys, pass tokens); upper snake NAMES carry no lower case.
  [/\b(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}\b/g, HIDDEN],
];

const escapeRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Stands in for a kept public value while the shapes run; NUL never occurs in a shape, so no shape can match into it. */
const KEPT = /\u0000(\d+)\u0000/g;

/**
 * Masks the given secrets by value and every key-shaped string. `publicValues` (RT-1621: a ship job's merge SHA, full
 * and short) are values the caller knows are public: where one stands as a whole token it is not masked by a shape.
 * Secrets are masked first, so a secret is masked even when it equals or contains a public value; a public value inside
 * a longer run (a 64-hex key that starts with the SHA) is not a whole token and the run is masked as before.
 */
export function redact(text: string, secrets: readonly string[] = [], publicValues: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join(HIDDEN);
  const kept: string[] = [];
  // A text that already carries NUL could forge a stand-in: it gets no public values, everything is masked as before.
  const keep = out.includes('\u0000') ? [] : [...new Set(publicValues.filter((v) => v.length >= 7))].sort((a, b) => b.length - a.length);
  for (const value of keep) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(value)}(?![A-Za-z0-9_-])`, 'gi'), (match) => {
      kept.push(match);
      return `\u0000${kept.length - 1}\u0000`;
    });
  }
  for (const [shape, replacement] of SECRET_SHAPES) out = out.replace(shape, replacement);
  return kept.length ? out.replace(KEPT, (match, i: string) => kept[Number(i)] ?? match) : out;
}

const excerpt = (text: string, max = EXCERPT): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

export interface OpsEvidenceInput {
  code: string;
  at: string;
  model: string;
  tools: ToolCall[];
  verification: string;
  actions: string[];
  /** Heading and who did it; default: the ops agent's delivery. */
  heading?: string;
  actor?: string;
}

/** The ops agent's log for one request: every console tool call with an input summary and a result excerpt. */
export function buildOpsEvidence(input: OpsEvidenceInput, secrets: readonly string[]): string {
  const lines = [
    `# ${input.heading ?? 'Bằng chứng xử lý'} ${input.code}`, '',
    `- Thời điểm: ${input.at}`, `- Người làm: ${input.actor ?? 'trợ lý vận hành của hệ thống'} (${input.model})`,
    `- Số lần gọi công cụ: ${input.tools.length}`, '',
    '## Các thao tác ghi', ...(input.actions.length ? input.actions.map((a) => `- ${excerpt(a, 400)}`) : ['- Không có (chỉ đọc).']), '',
    '## Đã kiểm tra', input.verification.trim() || '(trống)', '',
    '## Nhật ký công cụ',
  ];
  input.tools.forEach((call, index) => {
    lines.push(
      '', `### ${index + 1}. ${call.name}${call.isError ? ' (lỗi)' : ''}`, `- Lúc: ${call.at}`,
      `- Đầu vào: ${excerpt(call.input, 400) || '(không có)'}`, `- Kết quả: ${excerpt(call.result) || '(trống)'}`,
    );
  });
  return redact(lines.join('\n'), secrets);
}

export interface StoredEvidence { id: string; filename: string }

/**
 * Stores a Markdown evidence file as an attachment of the request itself (visible like the request). Returns null when
 * the request already holds its maximum number of files; the caller then says so in text instead.
 */
export async function storeEvidence(
  env: Env, requestId: number, filename: string, markdown: string, uploadedBy: string, at: string,
): Promise<StoredEvidence | null> {
  const db = env.DB;
  const count = await db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE request_id = ?').bind(requestId).first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_FILES_PER_REQUEST) {
    console.warn(JSON.stringify({ event: 'evidence_not_stored', request: requestId, reason: 'file_limit' }));
    return null;
  }
  const id = crypto.randomUUID();
  const key = `requests/${requestId}/${id}.md`;
  const bytes = new TextEncoder().encode(markdown);
  const contentType = 'text/markdown; charset=utf-8';
  await env.FILES.put(key, bytes.buffer as ArrayBuffer, { httpMetadata: { contentType } });
  try {
    await db.batch([
      db.prepare(
        `INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
         VALUES (?, ?, NULL, 0, ?, ?, ?, ?, ?, ?)`,
      ).bind(id, requestId, filename, contentType, bytes.byteLength, key, uploadedBy, at),
      db.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'Trợ lý AI', 'agent', 'file_added', ?, ?)")
        .bind(requestId, filename, at),
    ]);
  } catch (error) {
    // The row is the source of truth: an object without a row would be an orphan nobody can see or delete.
    await env.FILES.delete(key);
    throw error;
  }
  return { id, filename };
}

/** A safe file name: request code, purpose, compact time. */
export const evidenceName = (code: string, purpose: string, at: string): string =>
  `${code}-${purpose}-${at.replace(/[-:]/g, '').slice(0, 15)}.md`;
