import type { Status, WaitingOn } from './shared';

/**
 * How a request is read, in two parts (ADR 0013): the stage it has reached (Giai đoạn) and its state inside that stage
 * (Trạng thái). Four stages, twelve states; every state belongs to exactly one stage and says who acts next, so a
 * list row answers "how far" and "whose move" at a glance. The stored workflow status and waiting_on stay the source of
 * truth; this is a pure view of them.
 */
export const STAGES = ['intake', 'execution', 'acceptance', 'closed'] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_LABELS: Record<Stage, string> = {
  intake: 'Tiếp nhận', execution: 'Thực hiện', acceptance: 'Nghiệm thu', closed: 'Kết thúc',
};
export const STAGE_HINTS: Record<Stage, string> = {
  intake: 'Yêu cầu mới, đang được xem xét trước khi làm',
  execution: 'Đã duyệt, đang được thực hiện',
  acceptance: 'Đã bàn giao, bên yêu cầu kiểm tra kết quả',
  closed: 'Đã khép lại, không còn việc gì phải làm',
};

export const STATES = [
  'review', 'needs_info',
  'queued', 'working', 'wait_owner', 'wait_partner', 'wait_hub', 'scheduled',
  'checking',
  'done', 'rejected', 'cancelled',
] as const;
export type State = (typeof STATES)[number];
/** Who moves the request next. `none` = nobody, it is closed. */
export type Actor = 'owner' | 'partner' | 'ai' | 'none';

interface StateInfo { stage: Stage; label: string; hint: string; actor: Actor }
export const STATE_INFO: Record<State, StateInfo> = {
  review: { stage: 'intake', label: 'Chờ duyệt', hint: 'Chủ dự án xem xét và duyệt yêu cầu', actor: 'owner' },
  needs_info: { stage: 'intake', label: 'Cần bổ sung', hint: 'Bên yêu cầu bổ sung thông tin còn thiếu để duyệt', actor: 'partner' },
  queued: { stage: 'execution', label: 'Chờ bắt đầu', hint: 'Đã duyệt và giao cho AI, sắp bắt đầu', actor: 'ai' },
  working: { stage: 'execution', label: 'Đang làm', hint: 'AI đang thực hiện, không chờ ai', actor: 'ai' },
  wait_owner: { stage: 'execution', label: 'Chờ chủ dự án', hint: 'Cần chủ dự án quyết định, cấp quyền hoặc xử lý sự cố; trả lời là AI làm tiếp', actor: 'owner' },
  wait_partner: { stage: 'execution', label: 'Chờ bên yêu cầu', hint: 'Cần bên yêu cầu trả lời hoặc cung cấp; trả lời là AI làm tiếp', actor: 'partner' },
  wait_hub: { stage: 'execution', label: 'Chờ việc đi trước hoặc năng lực hub', hint: 'Đang chờ một yêu cầu đi trước (xem "bị chặn bởi") hoặc một năng lực hub đang xây, hoặc khoá iMac đang cấp vào kit; xong là AI tự làm tiếp, không cần ai làm gì', actor: 'ai' },
  scheduled: { stage: 'execution', label: 'Đã đặt lịch', hint: 'AI đã hẹn giờ tự làm tiếp, không cần ai làm gì', actor: 'ai' },
  checking: { stage: 'acceptance', label: 'Chờ nghiệm thu', hint: 'Bên yêu cầu kiểm tra kết quả và nghiệm thu', actor: 'partner' },
  done: { stage: 'closed', label: 'Hoàn tất', hint: 'Đã nghiệm thu, hoàn tất', actor: 'none' },
  rejected: { stage: 'closed', label: 'Từ chối', hint: 'Không thực hiện, xem lý do trong yêu cầu', actor: 'none' },
  cancelled: { stage: 'closed', label: 'Đã hủy', hint: 'Đã hủy, không thực hiện tiếp', actor: 'none' },
};
export const ACTOR_LABELS: Record<Actor, string> = { owner: 'Chủ dự án', partner: 'Bên yêu cầu', ai: 'AI', none: '' };

const BY_STATUS: Record<Exclude<Status, 'in_progress'>, State> = {
  submitted: 'review', needs_info: 'needs_info', approved: 'queued', delivered: 'checking',
  accepted: 'done', rejected: 'rejected', cancelled: 'cancelled',
};
const BY_WAIT: Record<WaitingOn, State> = { owner: 'wait_owner', partner: 'wait_partner', scheduled: 'scheduled', hub: 'wait_hub' };

export interface Progress { stage: Stage; state: State }
export function progressOf(status: Status, waitingOn: WaitingOn | '' = ''): Progress {
  const state = status === 'in_progress' ? (waitingOn ? BY_WAIT[waitingOn] : 'working') : BY_STATUS[status];
  return { stage: STATE_INFO[state].stage, state };
}
