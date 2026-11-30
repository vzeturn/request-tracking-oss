import type { IntakeDraftData, IntakeMessage } from './intake';
import { validateRequestInput } from '../shared';
import { NO_CAPABILITY, type ChatModelDraft, type ChatOutcome } from './chat';

/**
 * RT-1690: the chat is the only way a person files a request, so it must keep working while the model cannot be
 * reached (every key resting, the budget spent, the provider down). This stand-in does no analysis: it writes the
 * person's own words into one draft, asks which project when it cannot tell, and says plainly that the AI is away.
 * Drafts the model wrote earlier in the conversation are returned untouched.
 */
export const OFFLINE_MODEL = 'offline';

export interface OfflineDraft { key: string; draft: IntakeDraftData; ready: boolean }
interface Project { id: string; name: string }

const fold = (text: string): string => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().trim();
const FILE_NOTE = /^\[Tệp gửi kèm: [^\]]*\]$/;
const BUG = /\b(loi|hong|bug|sai|khong (chay|ra|duoc|len|in|mo|vao)|treo|crash|bi (dung|do|mat))\b/;
const TITLE_MAX = 120;
const MIN_TITLE = 5;
const MIN_DESCRIPTION = 20;

/** The project a short answer names: its number in the list shown, its id, or its name. */
function namedProject(answer: string, projects: Project[]): string {
  const said = fold(answer);
  if (!said || said.length > 80) return '';
  const number = /^\d{1,2}$/.test(said) ? Number(said) : 0;
  if (number >= 1 && number <= projects.length) return projects[number - 1]!.id;
  return projects.find((p) => fold(p.id) === said || fold(p.name) === said)?.id ?? '';
}

/** A project the description mentions by name (only when exactly one is mentioned). */
function mentionedProject(text: string, projects: Project[]): string {
  const said = fold(text);
  const hits = projects.filter((p) => said.includes(fold(p.name)) || said.includes(fold(p.id)));
  return hits.length === 1 ? hits[0]!.id : '';
}

/** A long first line is cut at the last word that fits, never in the middle of one. */
const offlineTitle = (first: string): string => {
  const line = (first.split('\n').find((part) => part.trim() && !FILE_NOTE.test(part.trim())) ?? '').trim();
  if (line.length <= TITLE_MAX) return line;
  const head = line.slice(0, TITLE_MAX - 1);
  const space = head.lastIndexOf(' ');
  return `${(space > TITLE_MAX / 2 ? head.slice(0, space) : head).replace(/[\s,;:(\-–]+$/, '')}…`;
};

export function offlineTurn(projects: Project[], messages: IntakeMessage[], open: OfflineDraft[]): ChatOutcome {
  const said = messages.filter((m) => m.role === 'user').map((m) => m.text.trim()).filter(Boolean);
  // Short answers that only name a project are answers to our question, not part of the description.
  const answers = said.map((text) => namedProject(text, projects));
  const words = said.filter((_, i) => !answers[i]);
  const title = offlineTitle(words[0] ?? '');
  const base = { requested_action: '', comment: { request_id: null, body: '' }, capability: NO_CAPABILITY };
  const kept = open.map((item) => ({ ...item.draft, key: item.key, ready: item.ready }));
  // Drafts the model wrote stay as they are; only a draft this stand-in started (same title) is carried on.
  const mine = open.find((item) => item.draft.title === title);
  if (open.length > 0 && !mine) {
    return {
      turn: {
        ...base, intent: 'clarify', drafts: kept,
        reply: 'Trợ lý AI đang tạm ngưng nên mình chưa phân tích được lời bạn vừa gửi (lời bạn vẫn được lưu trong cuộc trò chuyện). Các bản nháp đang có vẫn tạo được: bạn xem lại rồi bấm tạo, hoặc thử lại sau ít phút.',
      },
      model: OFFLINE_MODEL, costUsd: 0,
    };
  }
  const description = words.join('\n');
  const projectId = answers.filter(Boolean).at(-1) || mine?.draft.project_id || (projects.length === 1 ? projects[0]!.id : mentionedProject(description, projects));
  const blank = {
    project_id: projectId, title, priority: 'normal' as const, severity: null, desired_date: '',
    description, business_reason: '', current_behavior: '', expected_behavior: '', steps_to_reproduce: '', acceptance_criteria: '',
    location: '', environment: '', affected_scope: '',
  };
  // The type is a guess from the words; a type whose extra required fields nobody filled would block the create, so the
  // first candidate the request rules accept as it stands is used (the team re-types it on triage).
  const guess = BUG.test(fold(description)) ? 'bug' as const : 'feature' as const;
  const accepted = ([guess, 'feature', 'change', 'question'] as const).find((type) => Object.keys(validateRequestInput({ ...blank, severity: '', type }).errors).length === 0);
  const ready = !!projectId && !!accepted && title.length >= MIN_TITLE && description.length >= MIN_DESCRIPTION;
  const draft: ChatModelDraft = { ...blank, type: accepted ?? guess, key: mine?.key ?? '', ready };
  const ask = !projectId
    ? `Việc này thuộc dự án nào? Trả lời bằng số hoặc tên:\n${projects.map((p, i) => `${i + 1}. ${p.name}`).join('\n')}`
    : !ready ? 'Bạn mô tả thêm giúp mình: việc cần làm là gì, đang gặp điều gì, mong muốn kết quả ra sao (ít nhất một câu đầy đủ).' : '';
  const reply = [
    'Trợ lý AI đang tạm ngưng, nên mình ghi lại nguyên văn lời bạn thành bản nháp (chưa phân tích, chưa tách thành nhiều việc).',
    ask || 'Bản nháp đã đủ để gửi: bạn xem lại rồi bấm tạo. Đội xử lý sẽ hỏi thêm trên yêu cầu nếu cần.',
  ].join('\n\n');
  return {
    turn: { ...base, reply, intent: ready ? 'create_request' : 'clarify', drafts: [...kept.filter((item) => item.key !== mine?.key), draft] },
    model: OFFLINE_MODEL, costUsd: 0,
  };
}
