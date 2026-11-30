import { FIELD_LABELS } from '@shared';

/** A draft handed to the chat by the voice or documents page (RT-1690): the fields of a request, some still empty. */
export type HandedDraft = Record<string, string | null | undefined>;

const MAX_CHARS = 4000;
/** Fields shown first, in this order; every other filled text field follows under its form label. */
const LEAD: Array<[string, string]> = [['title', FIELD_LABELS.title], ['description', FIELD_LABELS.description]];
const EXTRA = (Object.keys(FIELD_LABELS) as Array<keyof typeof FIELD_LABELS>).filter((key) => key !== 'title' && key !== 'description');

/**
 * The first message of a chat seeded with a handed draft: what is already known, one field per line, so the assistant
 * fills its draft from it and asks only for what is missing. Nothing is created until the person confirms the card.
 */
export function draftMessage(draft: HandedDraft, projectName: (id: string) => string | undefined): string {
  const value = (key: string) => (typeof draft[key] === 'string' ? draft[key]!.trim() : '');
  const lines = ['Mình chuyển bản nháp yêu cầu này sang đây. Hãy hỏi thêm những gì còn thiếu rồi tạo yêu cầu.'];
  const project = value('project_id');
  if (project) lines.push(`Dự án: ${projectName(project) ?? project}`);
  if (value('tenant_name')) lines.push(`Khách hàng: ${value('tenant_name')}`);
  for (const [key, label] of [...LEAD, ...EXTRA.map((key) => [key, FIELD_LABELS[key]] as [string, string])]) {
    if (value(key)) lines.push(`${label}: ${value(key)}`);
  }
  if (value('desired_date')) lines.push(`Ngày mong muốn: ${value('desired_date')}`);
  return lines.join('\n').slice(0, MAX_CHARS);
}

/** The quiet note a /chat?project=<id> link adds to the first turn, so the assistant files the request there. */
export const projectNote = (id: string, name: string): string => `[Dự án đã chọn: ${name} (${id})]`;
