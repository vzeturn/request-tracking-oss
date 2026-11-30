import {
  ACTION_LABELS, FIELD_LABELS, INVESTIGATION_STAGE_LABELS, PRIORITY_LABELS, REJECT_GROUND_LABELS, SEVERITY_LABELS,
  STAGE_HINTS, STAGE_LABELS, STATE_INFO, STATUS_LABELS, TASK_STATUS_LABELS, TRIAGE_COMPLETENESS_LABELS, TRIAGE_COMPLIANCE_LABELS,
  TRIAGE_RECOMMENDATION_LABELS, TRIAGE_TIER_LABELS, TYPE_HINTS, TYPE_LABELS, WAITING_LABELS, WORK_KIND_LABELS,
  type Action, type State,
} from '@shared';
import { section } from '../entry';

// Enum labels: the Vietnamese comes from the shared maps the Worker, e-mails and Discord also use; only English is here.

const STATE_VI = Object.fromEntries(Object.entries(STATE_INFO).map(([k, v]) => [k, v.label])) as Record<State, string>;
const STATE_HINT = Object.fromEntries(Object.entries(STATE_INFO).map(([k, v]) => [k, v.hint])) as Record<State, string>;

const STATE_EN: Record<State, string> = {
  review: 'Awaiting approval', needs_info: 'Needs info', queued: 'Queued', working: 'In progress',
  wait_owner: 'Waiting on owner', wait_partner: 'Waiting on requester', wait_hub: 'Waiting on hub capability',
  scheduled: 'Scheduled', checking: 'Awaiting acceptance', done: 'Done', rejected: 'Rejected', cancelled: 'Cancelled',
};
/** One word per state for the compact pill on phones. */
const STATE_SHORT_EN: Record<State, string> = {
  review: 'Review', needs_info: 'Needs info', queued: 'Queued', working: 'Working', wait_owner: 'Owner', wait_partner: 'Requester',
  wait_hub: 'Hub', scheduled: 'Scheduled', checking: 'Acceptance', done: 'Done', rejected: 'Rejected', cancelled: 'Cancelled',
};
const STATE_SHORT_VI: Record<State, string> = {
  review: 'Chờ duyệt', needs_info: 'Cần bổ sung', queued: 'Chờ làm', working: 'Đang làm', wait_owner: 'Chờ chủ DA', wait_partner: 'Chờ bên YC',
  wait_hub: 'Chờ hub', scheduled: 'Đã hẹn', checking: 'Nghiệm thu', done: 'Xong', rejected: 'Từ chối', cancelled: 'Đã hủy',
};

const ACTION_EN: Record<Action, string> = {
  approve: 'Approve', reject: 'Reject', request_info: 'Ask for info', resubmit: 'Send details', start: 'Start work',
  deliver: 'Deliver', accept: 'Accept', reopen: 'Not done, redo', cancel: 'Cancel request',
};

export const enums = {
  ...section('state', STATE_EN, STATE_VI, STATE_HINT),
  ...section('status', {
    submitted: 'Awaiting approval', needs_info: 'Needs more info', approved: 'Approved, queued', rejected: 'Rejected',
    in_progress: 'In progress', delivered: 'Delivered, awaiting acceptance', accepted: 'Done', cancelled: 'Cancelled',
  }, STATUS_LABELS),
  ...section('stateShort', STATE_SHORT_EN, STATE_SHORT_VI),
  ...section('stage', { intake: 'Intake', execution: 'Execution', acceptance: 'Acceptance', closed: 'Closed' }, STAGE_LABELS, STAGE_HINTS),
  ...section('type', {
    bug: 'Bug report', change: 'Change', feature: 'New feature', ui: 'UI / UX', report: 'Report / printing',
    integration: 'Integration', data: 'Data / configuration', question: 'Question / support',
  }, TYPE_LABELS, TYPE_HINTS),
  ...section('prio', { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' }, PRIORITY_LABELS),
  ...section('sev', {
    minor: 'Minor - workaround exists', major: 'Major - one feature affected', critical: 'Critical - wrong money or data',
    blocker: 'Blocker - operations stopped',
  }, SEVERITY_LABELS),
  ...section('task', { todo: 'To do', doing: 'Doing', done: 'Done', cancelled: 'Cancelled' }, TASK_STATUS_LABELS),
  ...section('work', {
    labor: 'Labour', design: 'Design', ai: 'AI', cloud: 'Cloud infrastructure', service: 'Third-party service', other: 'Other',
  }, WORK_KIND_LABELS),
  ...section('wait', {
    owner: 'Waiting on owner', partner: 'Waiting on requester', scheduled: 'Scheduled', hub: 'Waiting on hub capability',
  }, WAITING_LABELS),
  ...section('action', ACTION_EN, ACTION_LABELS),
  'action.reopenClosed': { en: 'Reopen to add details', vi: 'Mở lại để bổ sung' },
  'action.reopenRejected': { en: 'Ask the owner to reconsider', vi: 'Đề nghị chủ dự án xem lại' },
  ...section('field', {
    title: 'Title', severity: 'Severity', description: 'Description', business_reason: 'Reason / business value',
    current_behavior: 'Current behaviour', expected_behavior: 'Expected result', steps_to_reproduce: 'Steps to reproduce',
    acceptance_criteria: 'Acceptance criteria', location: 'Screen / feature / URL', environment: 'Environment',
    affected_scope: 'Affected scope',
  }, FIELD_LABELS),
  ...section('role', { owner: 'Owner', partner: 'Partner', viewer: 'Viewer' }, { owner: 'Chủ dự án', partner: 'Đối tác', viewer: 'Chỉ xem' }),
  ...section('triageReady', { ready: 'Ready to work on', gaps: 'Workable, some open questions', blocked: 'Missing info, cannot start' }, TRIAGE_COMPLETENESS_LABELS),
  ...section('triageTier', { simple: 'Simple', standard: 'Standard', hard: 'Hard' }, TRIAGE_TIER_LABELS),
  ...section('triageRec', { approve: 'Approve', ask: 'Ask first', reject: 'Reject', discuss: 'Your call' }, TRIAGE_RECOMMENDATION_LABELS),
  ...section('triageCompliance', {
    ok: 'No compliance issue found', concern: 'Compliance point to weigh', violation: 'Breaks a law or standard: do not do',
  }, TRIAGE_COMPLIANCE_LABELS),
  ...section('rejectGround', {
    none: 'Not rejecting', illegal: 'Doing it would break a law or mandatory standard', out_of_scope: 'Outside the product scope',
    wrong_direction: 'Goes against how the product is meant to work', duplicate_done: 'Already exists or already done',
    not_meaningful: 'No content or business value (test, spam, contradiction)',
  }, REJECT_GROUND_LABELS),
  ...section('investigation', {
    investigating: 'Investigating', identified: 'Cause identified', fixing: 'Fixing', monitoring: 'Fixed, monitoring',
  }, INVESTIGATION_STAGE_LABELS),
};
