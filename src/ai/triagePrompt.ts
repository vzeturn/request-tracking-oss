import { FIELD_LABELS, PRIORITY_LABELS, TYPE_LABELS, requestCode, type Priority, type RequestType } from '../shared';
import type { TriageBrief } from './triager';
import { untrusted } from './untrusted';

/**
 * The text of a pre-review reading (ADR 0021), without the database: services/triage.ts loads the rows, this writes
 * them out, and the injection suite (RT-0515) feeds it hostile rows through the very same path. Everything the
 * requester, other requests or the repository wrote is framed as <untrusted_data> (RT-0503, OWASP LLM01).
 */

export const CONTENT_FIELDS = [
  'description', 'business_reason', 'current_behavior', 'expected_behavior', 'steps_to_reproduce',
  'acceptance_criteria', 'location', 'environment', 'affected_scope',
] as const;

type Row = Record<string, unknown>;

export const clip = (value: unknown, max: number): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

export interface TriageSource {
  request: Row;
  project: { name: string; description: string };
  knowledge: { summary: string; snapshot: string };
  /** The project's other requests, newest first. */
  others: Row[];
  /** Public comments, newest first (as the query returns them). */
  comments: Row[];
  /** Attachments on the request, and how many of them are pictures sent along. */
  files: number;
  seen: number;
}

function knowledgeLines(summary: string, snapshot: string): string[] {
  const lines: string[] = [];
  if (summary.trim()) lines.push('', '## Hiểu biết về dự án (do nhóm làm soạn, chỉ để bạn hiểu dự án)', untrusted('project_knowledge', clip(summary, 8000)));
  if (snapshot.trim()) lines.push('', '## Ảnh chụp mã nguồn gần nhất (tài liệu, cấu trúc, lịch sử thay đổi; chỉ để bạn hiểu dự án)', untrusted('repository', clip(snapshot, 24000)));
  if (!lines.length) lines.push('', '(Chưa có hiểu biết chi tiết về dự án: đánh giá dựa trên mô tả và các yêu cầu gần đây.)');
  return lines;
}

/**
 * The brief, and `content`: the requester's own text unframed, which the caller hashes to tell whether a reading can
 * be reused (the hash must not change when only the framing does).
 */
export function composeTriageBrief(src: TriageSource): { brief: TriageBrief; content: string } {
  const { request } = src;
  const head: string[] = [
    `# Yêu cầu cần đánh giá: ${requestCode(request.id as number)}`,
    `Loại do người gửi chọn: ${TYPE_LABELS[request.type as RequestType] ?? request.type}`,
    `Ưu tiên do người gửi chọn: ${PRIORITY_LABELS[request.priority as Priority] ?? request.priority}`,
  ];
  if (request.severity) head.push(`Mức nghiêm trọng: ${request.severity}`);
  // From here on is what the requester wrote; type, priority and severity above may be set by the reading itself.
  const body: string[] = [];
  if (request.desired_date) body.push(`Ngày mong muốn: ${request.desired_date}`);
  const unseen = src.files - src.seen;
  body.push(
    `Tệp đính kèm: ${src.files}${src.seen ? ` · ${src.seen} ảnh kèm ở cuối để bạn xem` : ''}${unseen > 0 ? ` · ${unseen} tệp khác bạn không xem được` : ''}`,
    '', '## Tiêu đề', clip(request.title, 300),
  );
  for (const field of CONTENT_FIELDS) {
    const value = clip(request[field], 4000);
    if (value) body.push('', `## ${FIELD_LABELS[field]}`, value);
  }
  const talk = [...src.comments].reverse();
  if (talk.length) {
    body.push('', '## Trao đổi đến nay (cũ trước, mới sau)');
    for (const c of talk) body.push(`- ${c.author_kind === 'partner' ? 'Người gửi' : 'Nhóm làm'}: ${clip(c.body, 1500)}`);
  }
  const shared: string[] = [
    `# Dự án: ${src.project.name}`,
    clip(src.project.description, 600) || '(chưa có mô tả)',
    ...knowledgeLines(src.knowledge.summary, src.knowledge.snapshot),
  ];
  const listed: string[] = [];
  for (const o of src.others) {
    listed.push(`- id ${o.id} (${requestCode(o.id as number)}) · ${TYPE_LABELS[o.type as RequestType] ?? o.type} · ${o.status} · ${String(o.created_at).slice(0, 10)} · ${clip(o.title, 160)}`);
    const gist = clip(String(o.description ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' '), 240);
    if (gist) listed.push(`  ${gist}`);
  }
  const recent = [
    '## Các yêu cầu gần đây của dự án (để nhận ra việc trùng hoặc liên quan; bỏ qua chính yêu cầu đang đánh giá)',
    listed.length ? untrusted('recent_requests', listed.join('\n')) : 'Không có.',
  ];
  const content = body.join('\n');
  return {
    brief: { shared: shared.join('\n'), recent: recent.join('\n'), request: `${head.join('\n')}\n${untrusted('request', content)}` },
    content,
  };
}
