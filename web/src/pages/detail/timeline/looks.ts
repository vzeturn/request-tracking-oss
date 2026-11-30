import { FIELD_LABELS, type Action, type EventDto } from '@shared';
import type { IconName } from '../../../components/Icon';
import type { Key } from '../../../i18n';

/** How each event kind reads on the timeline: label, icon and tone colour. */
export type Tone = 'accent' | 'positive' | 'negative' | 'warning' | 'info' | 'review' | 'muted';
export interface Look { label: Key; icon: IconName; tone: Tone }

const ACTION_LOOK: Record<Action, Omit<Look, 'label'>> = {
  approve: { icon: 'approved', tone: 'accent' }, start: { icon: 'working', tone: 'accent' }, resubmit: { icon: 'chat', tone: 'accent' },
  request_info: { icon: 'question', tone: 'warning' }, reopen: { icon: 'working', tone: 'warning' },
  deliver: { icon: 'box', tone: 'review' }, accept: { icon: 'seal', tone: 'positive' },
  reject: { icon: 'rejected', tone: 'negative' }, cancel: { icon: 'slash', tone: 'negative' },
};
const EVENT_LOOK: Record<string, Look> = {
  created: { label: 'ev.created', icon: 'send', tone: 'accent' },
  created_ai_self: { label: 'ev.created_ai_self', icon: 'send', tone: 'info' },
  created_owner_direct: { label: 'ev.created_owner_direct', icon: 'send', tone: 'accent' },
  created_via_chat: { label: 'ev.created_via_chat', icon: 'chat', tone: 'info' },
  content_edited: { label: 'ev.content_edited', icon: 'doc', tone: 'muted' },
  delivery_updated: { label: 'ev.delivery_updated', icon: 'calendar', tone: 'muted' },
  ai_classified: { label: 'ev.ai_classified', icon: 'info', tone: 'info' },
  ai_auto_approved: { label: 'ev.ai_auto_approved', icon: 'approved', tone: 'info' },
  file_added: { label: 'ev.file_added', icon: 'paperclip', tone: 'info' },
  file_removed: { label: 'ev.file_removed', icon: 'paperclip', tone: 'muted' },
  evidence_prefilled: { label: 'ev.evidence_prefilled', icon: 'doc', tone: 'info' },
  partner_check_split: { label: 'ev.partner_check_split', icon: 'report', tone: 'info' },
  partner_check_child: { label: 'ev.partner_check_child', icon: 'report', tone: 'info' },
  partner_check_split_failed: { label: 'ev.partner_check_split_failed', icon: 'report', tone: 'warning' },
  soak_started: { label: 'ev.soak_started', icon: 'hourglass', tone: 'info' },
  soak_passed: { label: 'ev.soak_passed', icon: 'checkCircle', tone: 'positive' },
  soak_failed: { label: 'ev.soak_failed', icon: 'rejected', tone: 'negative' },
  evidence_signed: { label: 'ev.evidence_signed', icon: 'seal', tone: 'positive' },
  step_up_asked: { label: 'ev.step_up_asked', icon: 'lock', tone: 'warning' },
  step_up_auto_allowed: { label: 'ev.step_up_auto_allowed', icon: 'checkCircle', tone: 'positive' },
  step_up_used: { label: 'ev.step_up_used', icon: 'checkCircle', tone: 'positive' },
  step_up_denied: { label: 'ev.step_up_denied', icon: 'rejected', tone: 'negative' },
  priority_raised: { label: 'ev.priority_raised', icon: 'working', tone: 'warning' },
  unblocker_marked: { label: 'ev.unblocker_marked', icon: 'working', tone: 'warning' },
  blocker_alert: { label: 'ev.blocker_alert', icon: 'question', tone: 'negative' },
  reblocked: { label: 'ev.reblocked', icon: 'rejected', tone: 'warning' },
  evidence_failed: { label: 'ev.evidence_failed', icon: 'rejected', tone: 'warning' },
  acceptance_checks_generated: { label: 'ev.acceptance_checks_generated', icon: 'doc', tone: 'info' },
  acceptance_checks: { label: 'ev.acceptance_checks', icon: 'checkCircle', tone: 'info' },
  acceptance_checks_skipped: { label: 'ev.acceptance_checks_skipped', icon: 'rejected', tone: 'warning' },
  acceptance_sweep_accepted: { label: 'ev.acceptance_sweep_accepted', icon: 'approved', tone: 'positive' },
  acceptance_sweep_blocked: { label: 'ev.acceptance_sweep_blocked', icon: 'question', tone: 'warning' },
  self_accept_accepted: { label: 'ev.self_accept_accepted', icon: 'approved', tone: 'positive' },
  hub_ship_deployed: { label: 'ev.hub_ship_deployed', icon: 'box', tone: 'positive' },
  hub_ship_handed_off: { label: 'ev.hub_ship_handed_off', icon: 'question', tone: 'warning' },
  self_accept_asked: { label: 'ev.self_accept_asked', icon: 'question', tone: 'warning' },
  self_accept_watch: { label: 'ev.self_accept_watch', icon: 'hourglass', tone: 'info' },
  self_accept_watch_done: { label: 'ev.self_accept_watch_done', icon: 'approved', tone: 'positive' },
  self_accept_watch_reopened: { label: 'ev.self_accept_watch_reopened', icon: 'rejected', tone: 'warning' },
  self_accept_to_partner: { label: 'ev.self_accept_to_partner', icon: 'question', tone: 'info' },
  waiting_owner_hub_chose: { label: 'ev.waiting_owner_hub_chose', icon: 'approved', tone: 'info' },
  waiting_owner_kept: { label: 'ev.waiting_owner_kept', icon: 'question', tone: 'warning' },
  self_accept_evidence: { label: 'ev.self_accept_evidence', icon: 'box', tone: 'info' },
  acceptance_waived: { label: 'ev.acceptance_waived', icon: 'checkCircle', tone: 'info' },
  attachment_read: { label: 'ev.attachment_read', icon: 'paperclip', tone: 'muted' },
  capability_supplied: { label: 'ev.capability_supplied', icon: 'approved', tone: 'info' },
  org_grant: { label: 'ev.org_grant', icon: 'approved', tone: 'info' },
  task_added: { label: 'ev.task_added', icon: 'plus', tone: 'muted' },
  task_updated: { label: 'ev.task_updated', icon: 'halfCircle', tone: 'muted' },
  work_logged: { label: 'ev.work_logged', icon: 'coins', tone: 'muted' },
  waiting: { label: 'ev.waiting', icon: 'hourglass', tone: 'warning' },
  resumed: { label: 'ev.resumed', icon: 'working', tone: 'accent' },
  needs_info_sweep: { label: 'ev.needs_info_sweep', icon: 'working', tone: 'accent' },
  early_resume: { label: 'ev.early_resume', icon: 'working', tone: 'accent' },
  deferral_pulled: { label: 'ev.deferral_pulled', icon: 'working', tone: 'accent' },
  answered: { label: 'ev.answered', icon: 'chat', tone: 'accent' },
  handoff: { label: 'ev.handoff', icon: 'report', tone: 'muted' },
  audit: { label: 'ev.audit', icon: 'seal', tone: 'positive' },
  self_check: { label: 'ev.self_check', icon: 'approved', tone: 'positive' },
  investigation: { label: 'ev.investigation', icon: 'report', tone: 'info' },
  merged_into: { label: 'ev.merged_into', icon: 'slash', tone: 'muted' },
  merged_from: { label: 'ev.merged_from', icon: 'plus', tone: 'info' },
  wait_reminder: { label: 'ev.wait_reminder', icon: 'hourglass', tone: 'info' },
  decision: { label: 'ev.decision', icon: 'approved', tone: 'accent' },
  owner_wait_auto_answered: { label: 'ev.decision', icon: 'approved', tone: 'accent' },
  imac_mark_removed: { label: 'ev.decision', icon: 'approved', tone: 'accent' },
  imac_only_marked: { label: 'ev.decision', icon: 'approved', tone: 'accent' },
  auto_accept_notice: { label: 'ev.auto_accept_notice', icon: 'hourglass', tone: 'warning' },
  ai_auto_rejected: { label: 'ev.ai_auto_rejected', icon: 'rejected', tone: 'negative' },
  ops_handover: { label: 'ev.ops_handover', icon: 'report', tone: 'muted' },
  ai_accept_pass: { label: 'ev.ai_accept_pass', icon: 'seal', tone: 'positive' },
  ai_accept_sendback: { label: 'ev.ai_accept_sendback', icon: 'working', tone: 'warning' },
  accept_override: { label: 'ev.accept_override', icon: 'working', tone: 'review' },
  ai_accept_partner_confirm: { label: 'ev.ai_accept_partner_confirm', icon: 'hourglass', tone: 'review' },
  ai_accept_owner_hold: { label: 'ev.ai_accept_owner_hold', icon: 'hourglass', tone: 'warning' },
  ai_accept_partner_check_hold: { label: 'ev.ai_accept_partner_check_hold', icon: 'hourglass', tone: 'review' },
  accept_waiver: { label: 'ev.accept_waiver', icon: 'doc', tone: 'warning' },
  accept_ai_gate_flag: { label: 'ev.accept_ai_gate_flag', icon: 'question', tone: 'warning' },
  accept_partner_check_flag: { label: 'ev.accept_partner_check_flag', icon: 'question', tone: 'warning' },
  partner_check_confirmed: { label: 'ev.partner_check_confirmed', icon: 'checkCircle', tone: 'positive' },
  deliver_site_check_missing: { label: 'ev.deliver_site_check_missing', icon: 'question', tone: 'warning' },
  deliver_reopen_answers: { label: 'ev.deliver_reopen_answers', icon: 'checkCircle', tone: 'info' },
  deliver_reopen_unanswered: { label: 'ev.deliver_reopen_unanswered', icon: 'question', tone: 'warning' },
  deliver_close_held: { label: 'ev.deliver_close_held', icon: 'hourglass', tone: 'review' },
  deliver_open_tasks_reason: { label: 'ev.deliver_open_tasks_reason', icon: 'question', tone: 'warning' },
  deliver_labor_by_hub: { label: 'ev.deliver_labor_by_hub', icon: 'question', tone: 'info' },
  open_tasks_hold: { label: 'ev.open_tasks_hold', icon: 'hourglass', tone: 'review' },
  deliver_close_flag: { label: 'ev.deliver_close_flag', icon: 'question', tone: 'warning' },
  confirm_ai_gate_flag: { label: 'ev.confirm_ai_gate_flag', icon: 'question', tone: 'warning' },
  review: { label: 'ev.review', icon: 'seal', tone: 'info' },
  due_lease_revoked: { label: 'ev.due_lease_revoked', icon: 'working', tone: 'info' },
  requeue_idle: { label: 'ev.requeue_idle', icon: 'working', tone: 'info' },
  health_fix: { label: 'ev.health_fix', icon: 'working', tone: 'info' },
  claim_released: { label: 'ev.claim_released', icon: 'working', tone: 'info' },
  machine_claim_released: { label: 'ev.machine_claim_released', icon: 'working', tone: 'info' },
  auto_evidence: { label: 'ev.auto_evidence', icon: 'box', tone: 'info' },
  auto_accept_evidence: { label: 'ev.auto_accept_evidence', icon: 'seal', tone: 'positive' },
};

/** Shown for a kind this build does not know yet (a newer server): a plain word, never the internal code. */
export const UNKNOWN_LOOK: Look = { label: 'ev.other', icon: 'circle', tone: 'muted' };

/** Every kind with its own label, so a test can prove each kind the server writes is covered. */
export const KNOWN_EVENT_KINDS: readonly string[] = Object.keys(EVENT_LOOK);
const DONE_WORDS = new Set(['Xong', 'Hoàn tất']);

/** Column names stored by "delivery_updated" / "content_edited", in words the requester knows. */
const FIELD_WORDS: Record<string, string> = {
  ...(FIELD_LABELS as Record<string, string>),
  estimate_hours: 'số giờ ước tính', estimate_cost_vnd: 'chi phí ước tính', planned_date: 'ngày dự kiến xong',
  planned_by: '', solution: 'giải pháp', result: 'kết quả', verification: 'phần đã kiểm tra', partner_check: 'phần cần kiểm tra',
  desired_date: 'ngày mong muốn', priority: 'mức ưu tiên', type: 'loại yêu cầu', project_id: 'dự án',
  'unblocker:on': 'bật Gỡ chặn', 'unblocker:off': 'bỏ Gỡ chặn',
  'requires_imac:on': 'bật Bắt buộc iMac xử lý', 'requires_imac:off': 'bỏ Bắt buộc iMac xử lý',
};
const fieldText = (detail: string): string => detail.split(/,\s*/).map((key) => FIELD_WORDS[key] ?? key)
  .filter(Boolean).map((word, i) => (i === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word.toLowerCase())).join(', ');

export function lookOf(kind: string): Look {
  if (kind.startsWith('action:')) {
    const action = kind.slice(7) as Action;
    const look = ACTION_LOOK[action];
    return look ? { label: `action.${action}`, ...look } : UNKNOWN_LOOK;
  }
  return EVENT_LOOK[kind] ?? UNKNOWN_LOOK;
}

/** One event as a line: the text, and the status it moved from/to when the event records a transition. */
export interface Entry {
  key: number; kind: string; look: Look; text: string; from?: string; to?: string; actor: string; at: string;
}

/** "A → B" on a status change, "Tên việc → Xong, ước tính" on a task: the moved-to word becomes a chip. */
export function toEntry(event: EventDto): Entry {
  const look = lookOf(event.kind);
  const base = { key: event.id, kind: event.kind, look, actor: event.actor, at: event.created_at };
  if (event.kind === 'delivery_updated' || event.kind === 'content_edited') return { ...base, text: fieldText(event.detail) };
  if (event.kind === 'waiting') {
    // "Chờ bên yêu cầu: câu hỏi…": who it waits on is the chip, the question is the text.
    const colon = event.detail.indexOf(': ');
    return colon < 0 ? { ...base, text: event.detail } : { ...base, to: event.detail.slice(0, colon), text: event.detail.slice(colon + 2) };
  }
  const transition = event.kind.startsWith('action:') || event.kind === 'self_check';
  if (transition) {
    // "Đã duyệt, chờ xử lý → Đang xử lý (đã tự kiểm tra)": status labels may hold commas, so split on the arrow only.
    const at = event.detail.indexOf(' → ');
    if (at < 0) return { ...base, text: event.detail };
    const target = event.detail.slice(at + 3).match(/^(.*?)\s*(\(.*\))?$/);
    return { ...base, from: event.detail.slice(0, at), to: target?.[1] ?? '', text: target?.[2]?.slice(1, -1) ?? '' };
  }
  const arrow = event.detail.match(/^(.*?)\s*→\s*([^,]+?)(?:,\s*(.*))?$/);
  if (!arrow) return { ...base, text: event.detail };
  const [, before = '', to = '', rest = ''] = arrow;
  const title = before.replace(/\s+(tên|ước tính),?$/, '').trim();
  const look2 = DONE_WORDS.has(to) ? { ...look, icon: 'checkCircle' as IconName, tone: 'positive' as Tone } : look;
  return { ...base, look: look2, text: [title, rest].filter(Boolean).join(' · '), to };
}

const FOLD_MS = 15 * 60 * 1000;

/**
 * Adding a task and finishing it a minute later is one fact, not two: a task_updated that only moves the status of the
 * task just added (same title, same person, within minutes) is folded into the "Thêm công việc" line as its chip.
 */
export function fold(events: readonly EventDto[]): Entry[] {
  const out: Entry[] = [];
  const openTask = new Map<string, number>();
  for (const event of events) {
    const entry = toEntry(event);
    if (event.kind === 'task_added') openTask.set(`${event.actor}|${event.detail}`, out.length);
    if (event.kind === 'task_updated' && entry.to) {
      const index = openTask.get(`${event.actor}|${entry.text}`);
      const added = index === undefined ? undefined : out[index];
      if (added && Date.parse(entry.at) - Date.parse(added.at) <= FOLD_MS) {
        out[index!] = { ...added, look: { ...entry.look, label: added.look.label }, to: entry.to };
        continue;
      }
    }
    out.push(entry);
  }
  return out;
}

/** "3 new tasks · 2 done · 1 work log": what a folded run of bookkeeping holds, at a glance (count and label key). */
export function runSummary(entries: readonly Entry[]): [number, Key][] {
  const count = (test: (e: Entry) => boolean): number => entries.filter(test).length;
  const parts: [number, Key][] = [
    [count((e) => e.kind === 'task_added'), 'run.tasks'],
    [count((e) => e.look.tone === 'positive'), 'run.done'],
    [count((e) => e.kind === 'task_updated' && e.look.tone !== 'positive'), 'run.taskUpdates'],
    [count((e) => e.kind === 'work_logged'), 'run.work'],
    [count((e) => e.kind === 'file_added' || e.kind === 'file_removed'), 'run.files'],
    [count((e) => e.kind === 'delivery_updated' || e.kind === 'content_edited'), 'run.info'],
    [count((e) => e.kind === 'handoff' || e.kind === 'ai_classified' || e.kind === 'ai_auto_approved'), 'run.internal'],
  ];
  return parts.filter(([n]) => n > 0);
}
