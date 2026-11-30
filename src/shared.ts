// Shared by the Worker and the web app: enums, Vietnamese labels, workflow rules and request validation.
// Keep this file free of platform types so both sides can import it.
import { STATE_INFO, progressOf } from './progress';
import type { EvidenceItem } from './evidenceItems';

export * from './progress';
export * from './timeline';
export * from './performanceModel';
export * from './evidenceItems';

export const REQUEST_TYPES = ['bug', 'change', 'feature', 'ui', 'report', 'integration', 'data', 'question'] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];

export const SEVERITIES = ['minor', 'major', 'critical', 'blocker'] as const;
export type Severity = (typeof SEVERITIES)[number];

/**
 * An emergency (ADR 0019): urgent priority, or a bug that blocks the main business or gets money or data wrong. Once
 * the AI pre-review confirms it, the request is approved and handed to a session ahead of all other work.
 */
export const isEmergency = (priority: string | null | undefined, severity: string | null | undefined): boolean =>
  priority === 'urgent' || severity === 'critical' || severity === 'blocker';

export const STATUSES = [
  'submitted', 'needs_info', 'approved', 'rejected', 'in_progress', 'delivered', 'accepted', 'cancelled',
] as const;
export type Status = (typeof STATUSES)[number];

export const TASK_STATUSES = ['todo', 'doing', 'done', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const WORK_KINDS = ['labor', 'design', 'ai', 'cloud', 'service', 'other'] as const;
export type WorkKind = (typeof WORK_KINDS)[number];
/** Kinds that count toward the month's total; the rest (AI, cloud, services) are shown for reference only. */
export const COUNTED_KINDS: readonly WorkKind[] = ['labor', 'design'];
/**
 * Why a cost row is not billed (RT-1596): each waived request or statement line names one rule of
 * docs/COST_BILLING_RULES.md, so the cost page and the invoice can say why instead of leaving the reader to guess.
 */
export const WAIVE_REASONS = ['spa_package', 'pda_regression', 'admin_internal', 'agent_upgrade', 'sr_internal', 'package_project', 'logged_free'] as const;
export type WaiveReason = (typeof WAIVE_REASONS)[number];
export const WAIVE_REASON_VI: Record<WaiveReason, string> = {
  spa_package: 'Thuộc gói SPA',
  pda_regression: 'Lỗi bản IIS/PDA — không tính',
  admin_internal: 'Quản trị nội bộ',
  agent_upgrade: 'Nâng cấp agent',
  sr_internal: 'Dự án nội bộ SR',
  package_project: 'Thuộc gói phát triển',
  logged_free: 'Ghi nhận 0 đ — không tính',
};
/** Owner's rates (docs/COST_BILLING_RULES.md); a stored statement may still override them for a month it covers. */
export const RATE_DEFAULTS = { standard: 500_000, promo: 350_000, promoUntil: '2026-12', design: 1_000_000 };
/** "1.234.567 đ": the money format of the cost page and the invoice. */
export const dong = (n: number): string => `${Math.round(n).toLocaleString('vi-VN')} đ`;
const decimal = (n: number): string => n.toLocaleString('vi-VN', { maximumFractionDigits: 2 });
/** Quantity × unit price, the urgent factor kept apart: "2 giờ × 350.000 đ/giờ ×1.2 khẩn cấp". */
export const unitText = (u: { hours: number; base_vnd: number; factor: number }): string =>
  `${decimal(u.hours)} giờ × ${dong(u.base_vnd)}/giờ${u.factor > 1 ? ` ×${u.factor} khẩn cấp` : ''}`;
export const usdText = (usd: number, usdVnd: number): string => `${decimal(usd)} USD × ${dong(usdVnd)}/USD`;
/** A line's explanation without internal derivations (the AI price factor, the session share): partners see item, quantity × unit price and reason only. */
export const publicBasis = (basis: string): string => basis.replace(/\s*\((?:×|x\d|hệ số|factor)[^)]*\)/gi, '').trim();
/** Hosting lines (servers, volumes, R2, Workers) are always billed; the package never waives them. */
export const isInfraItem = (item: string): boolean => /Máy chủ|Lưu trữ|Cloudflare|Fly|Hạ tầng/i.test(item);
/** Design hours are priced at this multiple of the labor rate. */
export const DESIGN_RATE_MULTIPLIER = 2;

export const COMMENT_KINDS = ['comment', 'question', 'answer', 'decision'] as const;
export type CommentKind = (typeof COMMENT_KINDS)[number];

export const ROLES = ['owner', 'partner', 'viewer'] as const;
export type Role = (typeof ROLES)[number];
/** Who performs an action: a signed-in person (by role) or the coding agent on the iMac. */
export type ActorKind = Role | 'agent';

export const TYPE_LABELS: Record<RequestType, string> = {
  bug: 'Báo lỗi',
  change: 'Chỉnh sửa chức năng',
  feature: 'Tính năng mới',
  ui: 'Giao diện / trải nghiệm',
  report: 'Báo cáo / in ấn',
  integration: 'Tích hợp hệ thống',
  data: 'Dữ liệu / cấu hình',
  question: 'Hỏi đáp / hỗ trợ',
};

export const TYPE_HINTS: Record<RequestType, string> = {
  bug: 'Hệ thống chạy sai so với thiết kế hoặc so với trước đây.',
  change: 'Chức năng đang có nhưng cần hoạt động khác đi.',
  feature: 'Chức năng chưa có trong hệ thống.',
  ui: 'Bố cục, màu sắc, câu chữ, thao tác trên màn hình.',
  report: 'Mẫu báo cáo, mẫu in, số liệu xuất ra.',
  integration: 'Kết nối với hệ thống khác (PMS, hóa đơn, thanh toán, Zalo...).',
  data: 'Nhập, sửa, chuyển đổi dữ liệu hoặc thay đổi cấu hình.',
  question: 'Cần giải thích cách dùng hoặc cần hỗ trợ vận hành.',
};

export const PRIORITY_LABELS: Record<Priority, string> = {
  low: 'Thấp', normal: 'Bình thường', high: 'Cao', urgent: 'Khẩn cấp',
};

export const SEVERITY_LABELS: Record<Severity, string> = {
  minor: 'Nhẹ - có cách làm khác',
  major: 'Nặng - ảnh hưởng một chức năng',
  critical: 'Nghiêm trọng - sai tiền hoặc sai dữ liệu',
  blocker: 'Chặn vận hành - không làm việc được',
};

export const STATUS_LABELS: Record<Status, string> = {
  submitted: 'Chờ duyệt',
  needs_info: 'Cần bổ sung thông tin',
  approved: 'Đã duyệt, chờ xử lý',
  rejected: 'Từ chối',
  in_progress: 'Đang xử lý',
  delivered: 'Đã bàn giao, chờ nghiệm thu',
  accepted: 'Hoàn tất',
  cancelled: 'Đã hủy',
};

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  todo: 'Chưa làm', doing: 'Đang làm', done: 'Xong', cancelled: 'Đã hủy',
};

export const WORK_KIND_LABELS: Record<WorkKind, string> = {
  labor: 'Công xử lý', design: 'Thiết kế', ai: 'AI', cloud: 'Hạ tầng cloud', service: 'Dịch vụ bên thứ ba', other: 'Khác',
};

/**
 * Why work under way is paused. owner: anything a person must handle, a decision, access, or an error the AI cannot fix
 * alone. partner: something only the requesting side can answer or provide. scheduled: the AI set itself a time to continue (a store
 * review, a nightly job, a later window); nobody has to act. hub: the AI hub lacks a capability it needs to handle or decide the
 * request (a tool, an access, a shared agent); another request builds it (waiting_blocked_by) and its hand-over resumes this
 * one, so no person is asked anything (RT-0194).
 */
export const WAITING_ON = ['owner', 'partner', 'scheduled', 'hub'] as const;

/**
 * The wait people see. A request a cloud session holds is stored as "scheduled" (its claim's fallback time) but is
 * being worked now, so it shows as in progress instead of "Đã đặt lịch" (RT-0281, owner 2026-11-20).
 */
export function shownWaiting(row: { waiting_on?: unknown; claimed_by?: unknown; claim_until?: unknown }, now = Date.now()): string {
  const waiting = typeof row.waiting_on === 'string' ? row.waiting_on : '';
  const cloudHolds = row.claimed_by === 'cloud' && typeof row.claim_until === 'string' && Date.parse(row.claim_until) > now;
  return waiting === 'scheduled' && cloudHolds ? '' : waiting;
}
export type WaitingOn = (typeof WAITING_ON)[number];
export const WAITING_LABELS: Record<WaitingOn, string> = {
  owner: 'Chờ chủ dự án', partner: 'Chờ bên yêu cầu', scheduled: 'Đã đặt lịch', hub: 'Chờ việc đi trước hoặc năng lực hub',
};
/** The state as people should read it (see progress.ts): paused work says who it waits on instead of "in progress". */
export function statusText(status: Status, waitingOn: WaitingOn | ''): string {
  return STATE_INFO[progressOf(status, waitingOn).state].label;
}

export const TERMINAL_STATUSES: readonly Status[] = ['accepted', 'rejected', 'cancelled'];
/** The requester may still edit the request content in these states. */
export const EDITABLE_STATUSES: readonly Status[] = ['submitted', 'needs_info'];

// ---------- workflow ----------

export const ACTIONS = [
  'approve', 'reject', 'request_info', 'resubmit', 'start', 'deliver', 'accept', 'reopen', 'cancel',
] as const;
export type Action = (typeof ACTIONS)[number];

export const ACTION_LABELS: Record<Action, string> = {
  approve: 'Duyệt',
  reject: 'Từ chối',
  request_info: 'Yêu cầu bổ sung',
  resubmit: 'Gửi bổ sung',
  start: 'Bắt đầu xử lý',
  deliver: 'Bàn giao',
  accept: 'Nghiệm thu',
  reopen: 'Chưa đạt, làm lại',
  cancel: 'Hủy yêu cầu',
};

interface Rule {
  from: readonly Status[];
  /** 'resume' returns to the status the request had before it asked for more information. */
  to: Status | 'resume';
  by: readonly ActorKind[];
  noteRequired: boolean;
}

/** Approval is the owner's alone: neither the partner nor the agent can approve or reject. */
export const RULES: Record<Action, Rule> = {
  approve: { from: ['submitted', 'needs_info'], to: 'approved', by: ['owner'], noteRequired: false },
  reject: { from: ['submitted', 'needs_info', 'approved'], to: 'rejected', by: ['owner'], noteRequired: true },
  request_info: {
    from: ['submitted', 'approved', 'in_progress'], to: 'needs_info', by: ['owner', 'agent'], noteRequired: true,
  },
  resubmit: { from: ['needs_info'], to: 'resume', by: ['partner', 'owner'], noteRequired: true },
  start: { from: ['approved'], to: 'in_progress', by: ['owner', 'agent'], noteRequired: false },
  deliver: { from: ['in_progress'], to: 'delivered', by: ['owner', 'agent'], noteRequired: false },
  accept: { from: ['delivered'], to: 'accepted', by: ['partner', 'owner'], noteRequired: false },
  // From "delivered" the work simply continues; a closed request goes back to the owner for approval.
  reopen: {
    from: ['delivered', 'accepted', 'rejected', 'cancelled'], to: 'in_progress', by: ['partner', 'owner'], noteRequired: true,
  },
  cancel: {
    from: ['submitted', 'needs_info', 'approved', 'in_progress', 'delivered'], to: 'cancelled',
    by: ['partner', 'owner'], noteRequired: true,
  },
};

/** A partner can only withdraw a request nobody has started on; the owner can cancel any open one. */
const PARTNER_CANCEL_FROM: readonly Status[] = ['submitted', 'needs_info'];

export function canDo(action: Action, status: Status, actor: ActorKind): boolean {
  const rule = RULES[action];
  if (!rule.by.includes(actor) || !rule.from.includes(status)) return false;
  if (action === 'cancel' && actor === 'partner') return PARTNER_CANCEL_FROM.includes(status);
  return true;
}

export function availableActions(status: Status, actor: ActorKind): Action[] {
  return ACTIONS.filter((a) => canDo(a, status, actor));
}

/** What the button says: reopening a closed request reads differently from sending a delivery back. */
export function actionLabel(action: Action, status: Status): string {
  if (action === 'reopen' && status === 'rejected') return 'Đề nghị chủ dự án xem lại';
  return action === 'reopen' && status !== 'delivered' ? 'Mở lại để bổ sung' : ACTION_LABELS[action];
}

export function nextStatus(action: Action, resumeStatus: Status | null, from?: Status): Status {
  if (action === 'reopen' && from && TERMINAL_STATUSES.includes(from)) return 'submitted';
  const to = RULES[action].to;
  if (to !== 'resume') return to;
  return resumeStatus && resumeStatus !== 'needs_info' ? resumeStatus : 'submitted';
}

// ---------- request content ----------

export interface RequestInput {
  project_id: string;
  type: RequestType;
  title: string;
  priority: Priority;
  severity: Severity | null;
  description: string;
  business_reason: string;
  current_behavior: string;
  expected_behavior: string;
  steps_to_reproduce: string;
  acceptance_criteria: string;
  location: string;
  environment: string;
  affected_scope: string;
  desired_date: string | null;
}

export type TextField =
  | 'description' | 'business_reason' | 'current_behavior' | 'expected_behavior'
  | 'steps_to_reproduce' | 'acceptance_criteria' | 'location' | 'environment' | 'affected_scope';

export const FIELD_LABELS: Record<TextField | 'title' | 'severity', string> = {
  title: 'Tiêu đề',
  severity: 'Mức độ nghiêm trọng',
  description: 'Mô tả yêu cầu',
  business_reason: 'Lý do / giá trị nghiệp vụ',
  current_behavior: 'Hiện trạng',
  expected_behavior: 'Kết quả mong muốn',
  steps_to_reproduce: 'Các bước tái hiện',
  acceptance_criteria: 'Tiêu chí nghiệm thu',
  location: 'Màn hình / chức năng / đường dẫn',
  environment: 'Môi trường',
  affected_scope: 'Phạm vi ảnh hưởng',
};

export const FIELD_HINTS: Record<TextField, string> = {
  description: 'Viết ngắn gọn điều cần làm, đủ để người chưa biết bối cảnh vẫn hiểu.',
  business_reason: 'Vì sao cần? Ai được lợi, tiết kiệm hay tránh được gì? Có hạn chót pháp lý hay vận hành không?',
  current_behavior: 'Hệ thống đang làm gì. Chép nguyên văn thông báo lỗi nếu có.',
  expected_behavior: 'Sau khi xử lý xong, hệ thống phải làm gì.',
  steps_to_reproduce: 'Đánh số từng bước: 1. Đăng nhập bằng tài khoản... 2. Mở màn hình... 3. Bấm...',
  acceptance_criteria: 'Danh sách điều kiện kiểm được để coi là xong. Mỗi dòng một điều kiện.',
  location: 'Tên màn hình, menu, hoặc đường dẫn đầy đủ nơi cần thay đổi.',
  environment: 'Chi nhánh / khách sạn, thiết bị, trình duyệt hoặc phiên bản app, tài khoản đang dùng.',
  affected_scope: 'Bao nhiêu người, chi nhánh hay giao dịch bị ảnh hưởng, từ khi nào.',
};

/**
 * Filing a request must be quick on a phone, so only the description is mandatory. Everything else is a
 * detail the requester may add, or the team asks for with "request_info" when it is really needed.
 */
const REQUIRED: Record<RequestType, readonly TextField[]> = {
  bug: ['description'], change: ['description'], ui: ['description'], feature: ['description'],
  report: ['description'], integration: ['description'], data: ['description'], question: ['description'],
};

/** Optional details offered for a type, most useful first. */
const OPTIONAL: Record<RequestType, readonly TextField[]> = {
  bug: ['current_behavior', 'expected_behavior', 'steps_to_reproduce', 'location', 'environment', 'affected_scope'],
  change: ['business_reason', 'current_behavior', 'expected_behavior', 'acceptance_criteria', 'location', 'environment', 'affected_scope'],
  ui: ['current_behavior', 'expected_behavior', 'acceptance_criteria', 'location', 'business_reason', 'environment'],
  feature: ['business_reason', 'acceptance_criteria', 'expected_behavior', 'location', 'affected_scope'],
  report: ['business_reason', 'acceptance_criteria', 'current_behavior', 'expected_behavior', 'location'],
  integration: ['business_reason', 'acceptance_criteria', 'expected_behavior', 'environment', 'affected_scope'],
  data: ['business_reason', 'location', 'current_behavior', 'expected_behavior', 'environment'],
  question: ['location', 'environment'],
};

export function requiredFields(type: RequestType): readonly TextField[] {
  return REQUIRED[type];
}

/** What a request filed without a type is stored as until the AI pre-review classifies it (RT-0272). */
export const UNCLASSIFIED_TYPE: RequestType = 'change';

export function shownFields(type: RequestType): TextField[] {
  return [...REQUIRED[type], ...OPTIONAL[type]];
}

export const LIMITS = { titleMin: 5, titleMax: 150, descriptionMin: 20, descriptionMax: 20000, textMin: 10, textMax: 5000 } as const;

/** Images in a description point at the request's own attachments by file name: `![](att:anh-1.png)`. */
export const ATTACHMENT_REF = 'att:';

/**
 * The description is Markdown (bold, lists, links, pasted images). This is its readable plain-text form for e-mail,
 * notifications, previews and length checks: images become "[ảnh]", links keep their text and address, marks are dropped.
 */
export function plainText(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '[ảnh]')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, label: string, url: string) => (label === url ? url : `${label} (${url})`))
    .replace(/^```[^\n]*$/gm, '')
    .replace(/^[ \t]{0,3}(#{1,6}|>)[ \t]?/gm, '')
    .replace(/(\*\*|__|~~|`)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*/g, '$1$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

/** Validates and normalises a request body. Returns field errors in Vietnamese, keyed by field name. */
export function validateRequestInput(raw: unknown): { value: RequestInput | null; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const text = (key: string): string => (typeof body[key] === 'string' ? (body[key] as string).trim() : '');

  const projectId = text('project_id');
  if (!projectId) errors.project_id = 'Chọn dự án.';

  // RT-0272: the form no longer asks for the type; an empty type is filed as UNCLASSIFIED_TYPE with every detail field
  // kept, and the AI pre-review sets the real type, priority and severity (ADR 0017). Any other value is still checked.
  const unclassified = body.type === undefined || body.type === null || body.type === '';
  const type = unclassified ? UNCLASSIFIED_TYPE : body.type;
  if (!isOneOf(REQUEST_TYPES, type)) {
    errors.type = 'Chọn loại yêu cầu.';
    return { value: null, errors };
  }

  const title = text('title');
  if (title.length < LIMITS.titleMin) errors.title = `Tiêu đề cần ít nhất ${LIMITS.titleMin} ký tự.`;
  else if (title.length > LIMITS.titleMax) errors.title = `Tiêu đề tối đa ${LIMITS.titleMax} ký tự.`;

  const priority = body.priority;
  if (!isOneOf(PRIORITIES, priority)) errors.priority = 'Chọn mức ưu tiên.';

  let severity: Severity | null = null;
  if (type === 'bug' && !unclassified) {
    if (isOneOf(SEVERITIES, body.severity)) severity = body.severity;
    else errors.severity = 'Chọn mức độ nghiêm trọng của lỗi.';
  }

  const required = REQUIRED[type];
  const shown = unclassified ? (Object.keys(FIELD_HINTS) as TextField[]) : shownFields(type);
  const texts = {} as Record<TextField, string>;
  for (const field of Object.keys(FIELD_HINTS) as TextField[]) {
    // A field the form does not show for this type is dropped, so stale text cannot ride along.
    const value = shown.includes(field) ? text(field) : '';
    texts[field] = value;
    const isDescription = field === 'description';
    const max = isDescription ? LIMITS.descriptionMax : LIMITS.textMax;
    if (value.length > max) {
      errors[field] = `${FIELD_LABELS[field]} tối đa ${max} ký tự.`;
    } else if (required.includes(field)) {
      // The description may be formatted: count what a reader sees, not the Markdown marks or image links.
      const min = isDescription ? LIMITS.descriptionMin : LIMITS.textMin;
      if ((isDescription ? plainText(value) : value).length < min) errors[field] = `${FIELD_LABELS[field]} cần ít nhất ${min} ký tự.`;
    }
  }

  let desiredDate: string | null = null;
  const rawDate = text('desired_date');
  if (rawDate) {
    if (DATE_RE.test(rawDate) && !Number.isNaN(Date.parse(rawDate))) desiredDate = rawDate;
    else errors.desired_date = 'Ngày mong muốn không hợp lệ (YYYY-MM-DD).';
  }

  if (Object.keys(errors).length > 0) return { value: null, errors };
  return {
    value: {
      project_id: projectId, type, title, priority: priority as Priority, severity, ...texts, desired_date: desiredDate,
    },
    errors,
  };
}

export function requestCode(id: number): string {
  return `RT-${String(id).padStart(4, '0')}`;
}

/** Accepts "RT-0012", "rt12" or "12". */
export function parseRequestCode(value: string): number | null {
  const match = /^(?:rt-?)?(\d{1,9})$/i.exec(value.trim());
  return match ? Number(match[1]) : null;
}

// ---------- API shapes ----------

/** `org_admin`: may run sensitive account actions in the project library for their organisation (ADR 0039). */
export interface UserDto { email: string; name: string; org: string; role: Role; active: boolean; org_admin: boolean }
/** An organisation whose projects are tracked here. */
export interface OrgDto { id: string; name: string }
export const PROJECT_KINDS = ['saas', 'dedicated'] as const;
export type ProjectKind = (typeof PROJECT_KINDS)[number];

export interface ProjectDto {
  id: string; name: string; org: string; description: string; active: boolean; sort: number;
  /** saas: many customers, onboarded step by step; dedicated: an app built for one customer (ADR 0042). */
  kind: ProjectKind;
  /** Only sent to the owner and the agent. */
  repo_path?: string | null; cost_project_id?: string | null;
}
export interface TaskDto {
  id: number; request_id: number; title: string; status: TaskStatus; estimate_hours: number | null;
  note: string; created_by: string; created_at: string; updated_at: string;
}
export interface CommentDto {
  id: number; request_id: number; author: string; author_kind: ActorKind; body: string;
  internal: boolean; source: string; created_at: string;
  /** 'question' = the team asks for more information; 'answer' = the requester's reply to it. */
  kind: CommentKind;
}
export interface EventDto { id: number; actor: string; actor_kind: ActorKind; kind: string; detail: string; created_at: string }
export interface AttachmentDto {
  id: string; request_id: number; comment_id: number | null; filename: string; content_type: string; size: number;
  uploaded_by: string; created_at: string;
}
export interface WorkLogDto {
  id: number; request_id: number | null; task_id: number | null; project_id: string; month: string;
  kind: WorkKind; description: string; hours: number | null; amount_vnd: number; created_by: string; created_at: string;
}
// ---------- AI pre-review ----------

export const TRIAGE_COMPLETENESS = ['ready', 'gaps', 'blocked'] as const;
export const TRIAGE_TIERS = ['simple', 'standard', 'hard'] as const;
export const TRIAGE_RECOMMENDATIONS = ['approve', 'ask', 'reject', 'discuss'] as const;
/** How a request gets done (ADR 0027): 'ops' through the project's admin console with no code, 'code' by a coding session. */
export const TRIAGE_HANDLING = ['ops', 'code'] as const;
export type TriageHandling = (typeof TRIAGE_HANDLING)[number];
export type TriageRecommendation = (typeof TRIAGE_RECOMMENDATIONS)[number];
export const TRIAGE_COMPLETENESS_LABELS: Record<(typeof TRIAGE_COMPLETENESS)[number], string> = {
  ready: 'Đủ thông tin để làm', gaps: 'Làm được, còn điểm nên hỏi', blocked: 'Thiếu thông tin, chưa thể bắt đầu',
};
export const TRIAGE_TIER_LABELS: Record<(typeof TRIAGE_TIERS)[number], string> = {
  simple: 'Đơn giản', standard: 'Trung bình', hard: 'Khó',
};
export const TRIAGE_RECOMMENDATION_LABELS: Record<TriageRecommendation, string> = {
  approve: 'Nên duyệt', ask: 'Nên hỏi lại trước', reject: 'Nên từ chối', discuss: 'Cần bạn cân nhắc',
};
/** Whether doing what is asked would break a law, a standard or the trust customers place in the product (ADR 0020). */
export const TRIAGE_COMPLIANCE = ['ok', 'concern', 'violation'] as const;
export type TriageCompliance = (typeof TRIAGE_COMPLIANCE)[number];
export const TRIAGE_COMPLIANCE_LABELS: Record<TriageCompliance, string> = {
  ok: 'Không thấy vấn đề tuân thủ', concern: 'Có điểm cần cân nhắc về tuân thủ', violation: 'Vi phạm luật/tiêu chuẩn: không nên làm',
};
/** Grounds on which the AI may turn a request down by itself (RT-0234, ADR 0041); 'none' when it would not. */
export const REJECT_GROUNDS = ['none', 'illegal', 'out_of_scope', 'wrong_direction', 'duplicate_done', 'not_meaningful'] as const;
export type RejectGround = (typeof REJECT_GROUNDS)[number];
export const REJECT_GROUND_LABELS: Record<RejectGround, string> = {
  none: 'Không từ chối',
  illegal: 'Làm theo yêu cầu sẽ vi phạm luật hoặc tiêu chuẩn bắt buộc',
  out_of_scope: 'Nằm ngoài phạm vi của sản phẩm',
  wrong_direction: 'Đi ngược cách sản phẩm được thiết kế đúng',
  duplicate_done: 'Việc này đã có hoặc đã làm xong',
  not_meaningful: 'Không có nội dung hay giá trị nghiệp vụ (thử nghiệm, spam, mâu thuẫn)',
};
/** What the AI pre-review concluded about a request. Advice for the owner; it decides nothing. */
export interface TriageVerdict {
  summary: string;
  completeness: (typeof TRIAGE_COMPLETENESS)[number];
  questions: string[];
  suggested_type: RequestType;
  suggested_priority: Priority;
  /** For a bug: how badly it hurts operations; 'none' for anything else. */
  suggested_severity: Severity | 'none';
  tier: (typeof TRIAGE_TIERS)[number];
  estimate_hours: number;
  /** Ids of requests that look like duplicates or are directly related. */
  related: number[];
  /** The open request this one asks for the same thing as, if any; null when none. */
  duplicate_of: number | null;
  /** With duplicate_of: this request covers more problems than that one, so it is the one to keep. */
  covers_more: boolean;
  compliance: TriageCompliance;
  /** Which law, standard or trust issue is at stake and why; empty when compliance is ok. */
  compliance_note: string;
  risks: string;
  recommendation: TriageRecommendation;
  reason: string;
  /** With exactly one question: 2-4 answers the requester can pick with one tap; empty otherwise. */
  quick_answers: string[];
  /** The request rewritten to the team's standard (RT-0159), for the owner to approve from; the requester's text stays. */
  proposed_title: string;
  proposed_description: string;
  proposed_criteria: string[];
  /** Doable through the admin console without code ('ops') or not ('code'). */
  handling: TriageHandling;
  /**
   * The work is the owner's alone to approve (ADR 0028): money, security, permissions, deploys, customer data, legal,
   * strategy. Absent on readings made before the field existed; such a reading never qualifies for auto-approval.
   */
  owner_only?: boolean;
  owner_only_reason?: string;
  /** With recommendation 'reject': the ground for turning it down (RT-0234); 'none' otherwise. */
  reject_ground?: RejectGround;
  /** With 'reject': what the requester can do instead to reach the same goal; empty otherwise. */
  alternative?: string;
}

/** Per-project rules for the AI approving routine requests on the owner's behalf (ADR 0028). Off unless turned on. */
export interface ApprovalPolicyDto {
  project_id: string;
  enabled: boolean;
  tiers: (typeof TRIAGE_TIERS)[number][];
  max_hours: number;
  exclude_types: RequestType[];
  updated_at: string | null;
  updated_by: string | null;
  /** TRIAGE_AUTO_APPROVE='0' stops it everywhere, whatever the project says. */
  globally_off: boolean;
}
/**
 * Where a request sits at intake, as the requester sees it (RT-0159): 'reading' while the AI pre-review is still to
 * read the current version, 'with_owner' once it has (or cannot), null for anything past intake.
 */
export type IntakeState = 'reading' | 'with_owner' | null;
export interface TriageDto extends TriageVerdict {
  /** The questions were sent to the requester by the pre-review itself. */
  asked: boolean;
  created_at: string;
}

/**
 * Where the investigation of an incident stands (ADR 0021), in the order such work moves through: still looking,
 * cause found, fix under way, fix out and being watched.
 */
export const INVESTIGATION_STAGES = ['investigating', 'identified', 'fixing', 'monitoring'] as const;
export type InvestigationStage = (typeof INVESTIGATION_STAGES)[number];
export const INVESTIGATION_STAGE_LABELS: Record<InvestigationStage, string> = {
  investigating: 'Đang điều tra', identified: 'Đã xác định nguyên nhân', fixing: 'Đang khắc phục', monitoring: 'Đã khắc phục, đang theo dõi',
};
/** One investigation update: what the team found, in words the requester can pass on to their customer. */
export interface InvestigationDto {
  id: number;
  stage: InvestigationStage;
  /** What was found: the cause, or what is known so far. */
  findings: string;
  /** Who and what is affected. */
  impact: string;
  /** What users can do meanwhile; empty when there is nothing. */
  workaround: string;
  /** A short message the requester can forward to their customer as it is. */
  customer_message: string;
  /** When the issue is expected to be resolved (ISO instant). */
  eta: string;
  author: string;
  created_at: string;
}

export interface RequestSummary {
  /** The SaaS project's customer the request is about (RT-0271); '' = the whole platform or not given. */
  tenant_id: string; tenant_name: string;
  id: number; code: string; project_id: string; project_name: string; org: string; org_name: string; type: RequestType; title: string;
  priority: Priority; severity: Severity | null; status: Status; requester_name: string; requester_email: string;
  desired_date: string | null; planned_date: string | null;
  /** Who set planned_date: '' nobody, 'ai' the scheduler (moves with the queue), 'manual' a person or session. */
  planned_by: '' | 'ai' | 'manual';
  tasks_total: number; tasks_done: number;
  created_at: string; updated_at: string;
  /** Set while work is under way but cannot move; '' when nothing blocks it. */
  waiting_on: WaitingOn | '';
  waiting_note: string;
  /** ISO time the work is expected to continue, '' when open-ended. */
  waiting_until: string;
  /** Answers the waited-on person can pick with one tap; empty when the question is open or already answered. */
  waiting_options: string[];
  /** For a hub wait: the request that builds the missing capability (id and code), null otherwise. */
  waiting_blocked_by: { id: number; code: string; title: string; status: Status } | null;
  /** The team has checked the result itself. */
  self_checked: boolean;
  /** Something only the partner can check is written down. */
  partner_check_needed: boolean;
  /** Random cross-check of a self-closed request: '' not drawn, 'pending' waits for a person, then 'passed' or 'failed'. */
  audit: Audit;
  /** The machine whose watcher holds this request (ADR 0022), '' none; held until claim_until. */
  claimed_by: string;
  claim_until: string;
  /** The Claude account (account-1..4) or machine (imac) that took the claim (RT-0774), '' none; claim_renewed_at is its heartbeat. */
  claim_account: string;
  /** Only the iMac works this request (RT-0427): the hub's ops agent and the cloud never take it. */
  requires_imac: boolean;
  /** The hub gave it to the iMac because its route must use Fable (RT-1301): the watcher opens a Fable session. */
  fable_route: boolean;
  /** "Gỡ chặn" (RT-0561): it unblocks other work, so the cloud and the watcher take it before everything else. */
  unblocker: boolean;
}
export type Audit = '' | 'pending' | 'passed' | 'failed';
export const ACCEPT_ROW_STATUS = ['met', 'not_met', 'needs_evidence', 'external'] as const;
export type AcceptRowStatus = (typeof ACCEPT_ROW_STATUS)[number];
/** A person's correction of one criterion's AI conclusion: set it met / not met, dismiss it, or clear the correction. */
export const ACCEPT_OVERRIDES = ['met', 'not_met', 'dismissed', 'cleared'] as const;
export type AcceptOverrideDecision = (typeof ACCEPT_OVERRIDES)[number];
export interface AcceptReviewRow {
  criterion: string; status: AcceptRowStatus; evidence: string; needed: string; provider: 'team' | 'partner' | 'owner';
  override: { decision: Exclude<AcceptOverrideDecision, 'cleared'>; note: string; actor: string; at: string } | null;
}
export interface AcceptReviewDto {
  check_id: number; state: string; summary: string; at: string; rows: AcceptReviewRow[];
  /** The verdict once people's corrections are counted (a dismissed row counts as met). */
  effective: 'pass' | 'missing_evidence' | 'fail';
  can_override: boolean;
  /** RT-1418: false when the verdict judged an earlier delivery (the request was reopened since); it no longer counts. */
  current: boolean;
}
/** RT-1440 (ADR 0154): what the hub gathers by itself for the current delivery, in this order. */
export const AUTO_EVIDENCE_KEYS = ['code', 'deploy', 'canary', 'tests', 'work_log', 'ai_check'] as const;
export type AutoEvidenceKey = (typeof AUTO_EVIDENCE_KEYS)[number];
/** ok: there; pending: still running (watch, AI check); failed: there and bad; missing: should be there; na: not needed. */
export type AutoEvidenceState = 'ok' | 'pending' | 'failed' | 'missing' | 'na';
export interface AutoEvidenceItem { key: AutoEvidenceKey; state: AutoEvidenceState; detail: string; link?: string }
/** complete = no item missing, pending or failed: the request may be accepted on its own (setting auto_accept_evidence). */
export interface AutoEvidenceDto { items: AutoEvidenceItem[]; complete: boolean; delivered_at: string; collected_at: string }
export type GateMode = 'off' | 'flag' | 'refuse';
/** GET /api/requests/:id/accept-form (RT-1440): what the acceptance form asks for, one field per piece of information. */
export interface AcceptFormDto {
  /** Every acceptance criterion in order: one "met" tick and a note each. */
  criteria: string[];
  /** Where the team says the result can be checked ("Nơi kiểm tra:" of the verification); '' when it names none. */
  place: string;
  /** Lines of the current AI check still not met: each needs its own reason (waivers) while the gate is on. */
  open_lines: { line: number; criterion: string; needed: string }[];
  /** The current AI check reached no verdict: one reason (waiver_reason) is needed while the gate is on. */
  no_verdict: boolean;
  check_id: number | null;
  ai_gate: GateMode;
  /** What only the requester's side can check; '' when nothing is left. */
  partner_check: string;
  partner_gate: GateMode;
  reason_min: number;
  /** The evidence the hub gathered, read now. */
  evidence: AutoEvidenceDto;
  /** True when complete evidence accepts the request on its own. */
  evidence_accept: boolean;
}
export interface RequestDetail extends RequestSummary, Omit<RequestInput, 'project_id' | 'type' | 'title' | 'priority' | 'severity' | 'desired_date'> {
  resume_status: Status | null;
  /** The latest AI pre-review (team only; null for the partner or when there is none). */
  triage: TriageDto | null;
  /** The AI pre-review's step at intake, shown to everyone. */
  intake: IntakeState;
  /** What the last session left for whoever continues (team only; '' for the partner). */
  handoff_note: string; handoff_at: string;
  /** RT-1072: what a cloud session needs (repo, install, keys, permissions, data, tools); team only, '' for the partner. */
  cloud_prep?: string;
  estimate_hours: number | null; estimate_cost_vnd: number | null;
  solution: string; result: string;
  /** What the team checked itself before handing over. */
  verification: string;
  /** What only the partner can check; empty when nothing is left for them. */
  partner_check: string;
  /** Evidence per acceptance criterion of the latest delivery (RT-0396); empty when it was delivered without. */
  evidence_items: EvidenceItem[];
  /** The latest AI acceptance check read box by box, with people's corrections (RT-0396); null when there is none. */
  accept_review: AcceptReviewDto | null;
  /** RT-1440: the evidence the hub gathered by itself for the current delivery; null before the first collection. */
  auto_evidence: AutoEvidenceDto | null;
  decided_by: string | null; decided_at: string | null; decision_note: string;
  /** Set when this request was folded into another as a duplicate (ADR 0020). */
  merged_into: number | null;
  /** Investigation updates of an incident, newest first (ADR 0021). */
  investigations: InvestigationDto[];
  started_at: string | null; delivered_at: string | null; closed_at: string | null;
  tasks: TaskDto[]; comments: CommentDto[]; events: EventDto[]; attachments: AttachmentDto[]; work_logs: WorkLogDto[];
  actions: Action[];
  can_edit: boolean;
}

/** Assistant inside a request (RT-0518 A3): POST /api/requests/:id/assist. Nothing in it is saved or posted by the hub. */
export type AssistKind = 'summary' | 'ask' | 'draft';
export type RequestAssistResult =
  | { ok: true; kind: AssistKind; text: string; why: string; used: string[]; model: string }
  | { ok: false; reason: string };

/** "14:30 18/11" in Vietnam time, for the moment a waiting request is expected to continue. */
export function resumeText(iso: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', hour12: false }).formatToParts(new Date(iso));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('hour')}:${get('minute')} ${get('day')}/${get('month')}`;
}

/** A delivery nobody answers is accepted on its own after this many days of silence (ADR 0015). */
export const AUTO_ACCEPT_DAYS = 3;
/** The requester is reminded this long before the automatic acceptance. */
export const AUTO_ACCEPT_NOTICE_HOURS = 24;
/** Hours of silence before a delivery the AI acceptance check passed is accepted (ADR 0029; env AUTO_ACCEPT_PASS_HOURS). */
export const AUTO_ACCEPT_PASS_HOURS = 24;
/** Event recorded when the AI acceptance check passed a partner's delivery. */
export const AI_PASS_EVENT = 'ai_accept_pass';
const DAY_MS = 86_400_000;

/**
 * When a delivered request is accepted automatically: AUTO_ACCEPT_DAYS after the delivery or the last message in the
 * conversation, whichever is later — any reply restarts the clock — and never sooner than AUTO_ACCEPT_NOTICE_HOURS
 * after the reminder. Null when the request is not waiting for acceptance.
 */
export function autoAcceptAt(request: {
  status: Status; delivered_at: string | null;
  comments: { internal: boolean; created_at: string }[]; events: { kind: string; created_at: string }[];
}): string | null {
  if (request.status !== 'delivered' || !request.delivered_at) return null;
  const anchor = request.comments.reduce((latest, c) => (!c.internal && c.created_at > latest ? c.created_at : latest), request.delivered_at);
  const passed = request.events.some((e) => e.kind === AI_PASS_EVENT && e.created_at >= request.delivered_at!);
  const quietDue = Date.parse(anchor) + (passed ? AUTO_ACCEPT_PASS_HOURS * 3_600_000 : AUTO_ACCEPT_DAYS * DAY_MS);
  const notice = request.events.filter((e) => e.kind === 'auto_accept_notice' && e.created_at >= anchor).at(-1);
  const due = notice ? Math.max(quietDue, Date.parse(notice.created_at) + AUTO_ACCEPT_NOTICE_HOURS * 3_600_000) : quietDue;
  return new Date(due).toISOString();
}
