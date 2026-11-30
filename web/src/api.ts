import type { AcceptFormDto, AcceptOverrideDecision, Status, ApprovalPolicyDto, AttachmentDto, OrgDto, PerformanceReport, ProjectDto, RequestAssistResult, AssistKind, RequestDetail, RequestSummary, UserDto, WaiveReason, WorkLogDto } from '@shared';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public fields?: Record<string, string>) {
    super(message);
  }
}

/** Exported for feature modules with their own endpoints (goals-api.ts). */
export async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, keepalive = false): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      signal,
      keepalive,
      // RT-1168: every call carries its own request id; the hub echoes it, logs it and tags its Sentry errors with it.
      headers: {
        'X-Request-Id': crypto.randomUUID(),
        ...(body instanceof FormData || body instanceof Blob || body === undefined
          ? (body instanceof Blob ? { 'Content-Type': body.type || 'application/octet-stream' } : {})
          : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : body instanceof FormData || body instanceof Blob ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Không kết nối được máy chủ. Kiểm tra mạng rồi thử lại.');
  }
  if (response.status === 401) {
    signIn();
    throw new ApiError(401, 'SESSION', 'Phiên đăng nhập đã hết hạn. Đang chuyển sang trang đăng nhập.');
  }
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => null) as { code?: string; message?: string; fields?: Record<string, string> } | null;
  if (!response.ok) {
    throw new ApiError(response.status, data?.code ?? 'ERROR', data?.message ?? `Lỗi máy chủ (${response.status}).`, data?.fields);
  }
  return data as T;
}

export interface SavedView { id: number; name: string; query: string; created_at: string }

/**
 * Completion forecast (RT-0518), GET /api/requests/:id/forecast. Mirrors `ForecastDto` in src/forecastDto.ts field for
 * field: web/ may import src/ only through @shared, and src/shared.ts is guarded by the golden-set gate (RT-0521).
 */
export interface ForecastDto {
  low_date: string; p50_date: string; high_date: string;
  /**
   * Similar finished cycles still longer than the time already spent (the ones the range is drawn from); null for anyone
   * but the owner when the pool spans every project (that count is hub-wide).
   */
  sample_size: number | null;
  /** 'project': same project and type; 'all': every project, of the same type when by_type. */
  basis: 'project' | 'all'; by_type: boolean;
  window_days: number; elapsed_days: number;
  /** The middle of the range lands after the date told to the partner (or their wished date when none was told). */
  late: boolean; late_reason: string;
  target_date: string | null; target_kind: 'told' | 'desired' | null;
}

/** "Hôm nay" box (RT-0518 A2), owner only: mirrors TodayView/TodayItem in src/services/todayBox.ts. */
export interface TodayItem {
  id: number; code: string; title: string; project_id: string; status: Status; priority: string; waiting_on: string;
  /** One line on why it needs the owner today: the AI's when `by` is 'ai', else written by the hub's rules. */
  reason: string;
  /** Facts the hub computed and gave the AI. */
  facts: string[];
  by: 'ai' | 'rule';
}
export interface TodayView {
  day: string; generated_at: string; source: 'ai' | 'rule';
  /** Why the rule order is used (no key, budget, invalid answer); empty otherwise. */
  note: string;
  items: TodayItem[]; refreshes_left: number; dismissed: number;
}

/** Search by words (RT-0518 A4): mirrors SearchParseResult in src/services/searchWords.ts. */
export interface ParsedFilter {
  states?: string[]; project?: string; org?: string; type?: string; tenant?: string; q?: string; priority?: string; updated_days?: number;
}
export interface SearchParse {
  ok: boolean; reason?: string;
  /** Why the plain keyword search is used (when ok is false). */
  note: string;
  filter: ParsedFilter; terms: string[]; why: string;
}

export interface Me {
  user: { email: string; name: string; role: 'owner' | 'partner' | 'viewer' };
  /** The partner's or viewer's own organisation; null for the owner and the agent, who see every organisation. */
  org: OrgDto | null;
  /** Organisations the actor may know about (ADR 0016). */
  orgs: OrgDto[];
  /** Whether costs and invoices are open to this actor. */
  billing: boolean;
  upload: { max_bytes: number; extensions: string[]; analyze_extensions: string[] };
}
// ---------- project library (ADR 0039) ----------
type LibraryToolName = 'overview' | 'tenants' | 'accounts' | 'action' | 'onboarding_schema' | 'onboarding_state' | 'onboarding_step';
type ProjectKind = 'saas' | 'dedicated';
export interface LibraryProject {
  id: string; name: string; org: string; org_name: string; description: string; kind: ProjectKind;
  channel: boolean; tools: Record<LibraryToolName, boolean>; can_act: boolean; unsupported: string[];
}
export interface LibraryIndex { owner: boolean; org_admin: boolean; projects: LibraryProject[] }
interface LibraryDeployment { name: string; url: string; environment: string; version: string; status: string; updated_at: string }
export interface LibraryOverview {
  console_url: string; environment: string; version: string; status: string; tenants_count: number | null; notes: string;
  customer_name: string; deployments: LibraryDeployment[];
}
// ---------- customer onboarding (ADR 0042) ----------
type OnboardingFieldType = 'text' | 'email' | 'phone' | 'url' | 'number' | 'date' | 'select' | 'textarea' | 'checkbox' | 'secret';
export interface OnboardingField {
  id: string; label: string; type: OnboardingFieldType; required: boolean; options: Array<{ value: string; label: string }>; hint: string; max: number | null;
}
export interface OnboardingStep { id: string; title: string; description: string; fields: OnboardingField[] }
export type OnboardingValue = string | number | boolean;
export interface OnboardingState {
  onboarding_id: string; tenant_id: string | null; name: string; current_step: string; completed_steps: string[];
  values: Record<string, OnboardingValue>; readiness: Array<{ id: string; label: string; ok: boolean; detail: string }>; ready: boolean;
}
export interface OnboardingSummary { onboarding_id: string; name: string; current_step: string; updated_at: string; ready: boolean }
export interface OnboardingStepInput {
  op: 'save' | 'finish' | 'cancel'; onboarding_id?: string; step_id?: string; values?: Record<string, OnboardingValue>; reason?: string;
}
export interface OnboardingResult {
  ok: boolean; audit_id: number; code?: string; message?: string; field_errors?: Record<string, string>; state?: OnboardingState;
  temp_password?: string; admin_login?: string; console_url?: string;
}
export interface LibraryTenant {
  tenant_id: string; name: string; hosts: string[]; status: string; plan: string | null; created_at: string;
  agent_install_url: string | null; agent_install_command: string | null;
}
export interface LibraryAccount {
  account_id: string; login: string; display_name: string; email: string | null; role: string; active: boolean; locked: boolean;
  mfa_enabled: boolean; passkeys: number; last_sign_in_at: string | null;
}
export type AccountAction = 'create' | 'reset_password' | 'reset_mfa' | 'reset_passkeys' | 'unlock';
export interface LibraryActionInput {
  scope: 'platform' | 'tenant'; tenant_id?: string; account_id?: string; action: AccountAction; reason: string;
  login?: string; display_name?: string; email?: string; role?: string;
}
export interface LibraryActionResult {
  ok: boolean; code?: string; account_id?: string; temp_password?: string; must_change?: boolean; sessions_revoked?: boolean; audit_id: number;
}
export interface LibraryAuditRow {
  id: number; actor: string; org: string; project_id: string; scope: string; tenant_id: string; account_id: string;
  action: string; reason: string; result: string; error_code: string; ip: string; created_at: string;
}
export interface SessionPerson { email: string; name: string; org: string; org_name: string; last_cut_at: string }
interface AccessConsole { name: string; url: string }
export interface AccessPerson extends SessionPerson { enrolled: boolean; last_login: string; consoles: AccessConsole[] }
export interface TrustLink { url: string; expires_hours: number; consoles: { name: string; url: string }[]; audit_id: number }
export interface AccessPeople { configured: boolean; launcher_url: string; enrol_url: string; people: AccessPerson[] }
export interface AccessPersonDetail extends AccessPerson {
  launcher_url: string; enrol_url: string;
  last_seen: { at: string; country: string; methods: string[]; ip: string; warp: boolean } | null;
  sessions: Array<{ console: string; hostname: string; issued_at: string; expires_at: string }>;
  failed_logins: Array<{ at: string; console: string }>;
}
export interface StepUpState { fresh: boolean; until: string | null; method: string; passkeys: number; email_code: boolean }

export interface StatementLine { item: string; basis?: string; amount_vnd: number; charged?: boolean; project?: string; usd?: number; org?: string; waive_reason?: WaiveReason }
export interface Statement {
  month: string; closed: boolean; generated_at: string; total_vnd: number; usd_vnd?: number;
  projects: { id: string; name: string; note?: string; lines: StatementLine[]; total_vnd: number }[];
  cloud?: { source?: string; lines: StatementLine[]; total_usd?: number; total_vnd: number };
  services?: { lines: StatementLine[]; total_vnd: number };
  assumptions?: {
    owner_hourly_vnd?: number; owner_hourly_standard_vnd?: number; owner_hourly_promo_label?: string;
    owner_hourly_promo_until?: string; design_hourly_vnd?: number; ai_plan?: string;
  };
}
/** Hours at one unit price on a request: unit_vnd = base_vnd × factor (factor > 1 only for the urgent surcharge). */
interface CostUnit { kind: 'labor' | 'design'; hours: number; unit_vnd: number; base_vnd: number; factor: number; amount_vnd: number }
export interface RequestCost {
  request_id: number; code: string; title: string; ai_vnd: number; ai_allocated: boolean; labor_vnd: number; labor_hours: number;
  design_vnd: number; design_hours: number; other_vnd: number; billable: boolean;
  /** RT-1596: the rule that waives it, what it adds to the project's value, the billed part, and its hours × unit price. */
  waive_reason: WaiveReason | null; value_vnd: number; charged_vnd: number; urgent: boolean; units: CostUnit[];
}
export interface ProjectCost {
  name: string; note: string; lines: StatementLine[]; logged_vnd: number; charged_vnd: number; waived_vnd: number;
  on_package: boolean; by_request: boolean; waive_reason: WaiveReason | null; requests: RequestCost[];
}
export interface CostModel {
  projects: ProjectCost[];
  cloud: { source: string; lines: StatementLine[]; charged_vnd: number; waived_vnd: number };
  services: { lines: StatementLine[]; charged_vnd: number };
  total_vnd: number; gross_vnd: number; waived_vnd: number;
}
export interface InvoiceRow { month: string; number: string; total_vnd: number; issued_at: string; issued_by: string; emailed_at: string | null; email_error: string | null }
export interface CostMonth {
  model: CostModel;
  month: string; statement: Statement | null; statement_total_vnd: number | null; closed: boolean; generated_at: string | null;
  work_logs: (WorkLogDto & { request_code: string | null; request_title: string | null; project_name: string })[];
  logged_total_vnd: number;
  reference_total_vnd: number;
  /** Growth since 00:00 Vietnam time of the day being viewed; null before the day's first rollup (RT-0391). */
  since_midnight: { day: string; taken_at: string; logged_vnd: number; reference_vnd: number } | null;
  /** The month's latest 8-hour rollup; measured coding-session AI is shown beside the logged cost (ADR 0066). */
  latest_run: {
    slot: string; ran_at: string; ai_measured_vnd: number;
    trace: { work_logs: number; ai_rows: number; ai_list_usd: number; ai_factor: number; defaults_used: string[]; usd_vnd_from: string | null; note: string } | null;
  } | null;
  /** When the hub last measured the month's cloud from Fly itself (RT-0425); null when the lines are the calculator's. */
  cloud_measured_at: string | null;
}

/** Sends the browser to /login (Cloudflare Access), at most once per 15 seconds so a failing login cannot loop. */
function signIn(): void {
  const KEY = 'rt-signin-at';
  try {
    const last = Number(window.sessionStorage.getItem(KEY) ?? 0);
    if (Date.now() - last < 15_000) return;
    window.sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    // Without session storage the loop guard is lost, not the sign-in.
  }
  // Come back to the page that was asked for (an e-mail link to a request), not to the list.
  const here = window.location.pathname;
  window.location.assign(here === '/' ? '/login' : `/login?next=${encodeURIComponent(here)}`);
}

export interface Device { id: number; email: string; kind: 'login' | 'device'; label: string; created_at: string; expires_at: string; last_seen_at: string }

/** A Mac enrolled for machine sync (ADR 0038); 'expired' is a pending one older than 24 hours. */
export interface SyncDevice {
  id: string; name: string; hostname: string; arch: string; os_version: string; fingerprint: string;
  status: 'pending' | 'approved' | 'revoked' | 'rejected' | 'expired'; created_at: string; approved_at: string | null;
  revoked_at: string | null; last_seen_at: string | null; last_ip: string | null; last_sealed: number | null; last_fetched: number | null;
}
export type RoadmapStatus = 'done' | 'doing' | 'wait' | 'todo' | 'proposed' | 'new';
export interface RoadmapRequest { id: number; title: string; status: string; waiting_on: string }
export interface RoadmapItem { id: number; seq: number; text: string; tags: string[]; origin: string; evidence: string; requests: RoadmapRequest[]; status: RoadmapStatus; waiting_on: string }
interface RoadmapStage { id: number; seq: number; name: string; horizon: string; theme: string; gate: string; origin: string; items: RoadmapItem[]; done: number; total: number }
export interface Roadmap { stages: RoadmapStage[]; off_roadmap: RoadmapRequest[]; done: number; total: number; current_stage: number | null; needs_next_stage: boolean; artifact_url?: string }
export interface SyncDevices { devices: SyncDevice[]; recovery_set: boolean; rekey_needed: boolean; latest_version: number | null }

export interface PrivacyRequest { id: number; user_email: string; kind: 'export' | 'deletion'; status: string; note: string; created_at: string; closed_at: string }
export interface MyData {
  generated_at: string;
  user: { email: string; name: string; org: string; role: string; created_at: string } | null;
  sessions: { kind: string; label: string; created_at: string; last_seen_at: string; revoked_at: string | null }[];
  requests: { code: string; title: string; status: string; created_at: string }[];
  comments: { request_code: string; created_at: string; body: string }[];
  comments_note?: string;
  privacy_requests: PrivacyRequest[];
  chat_sessions?: { id: number; created_at: string; request_id: number | null; transcript: IntakeMessage[] }[];
}

export interface IntakeMessage { role: 'user' | 'assistant'; text: string }

/** Chat intake (RT-0369): a pending comment or attachment the person may confirm on one of their own requests. */
export interface ChatPending { action: 'comment_own_request' | 'attach_own_request'; request_id: number; code: string; body: string }
/** RT-0581: what an owner's capability request in the chat did (filed, an open duplicate, waiting for the owner's click). */
export interface ChatCapability {
  state: 'filed' | 'duplicate' | 'pending' | 'invalid' | 'limit'; project_id: string; missing: string[]; risky: boolean; risk_reason: string;
  blocked_request_id: number | null; blocked_code: string | null; request_id: number | null; code: string | null;
  /** The request's status after the step; the card never claims an approval that did not happen. */
  status: Status | null;
}
/** What the server read from a Google Drive link (RT-0580); mirrors `ChatDriveView` in src/services/chatDrive.ts. */
export interface ChatDrive {
  name: string;
  size: number;
  files: { path: string; size: number; read: boolean; reason?: string }[];
  skipped_reason?: string;
  attachment_id: string | null;
}
export interface ChatTurnResult {
  session_id: number; reply: string; refused: boolean; ready: boolean; gaps: Record<string, string>;
  draft: Record<string, string | null> | null; pending: ChatPending | null; capability?: ChatCapability; drive?: ChatDrive;
  /** RT-1690: every draft of the conversation, in order, created ones included; absent on an older server. */
  drafts?: ChatDraftView[];
  /** RT-1690: the requests already created from this conversation. */
  requests?: ChatRequestRef[];
}
/** A request created from a chat conversation (RT-1690). */
export interface ChatRequestRef { id: number; code: string; title: string; status: string; project_id: string }
/** One draft of a conversation (RT-1690); `request` is set once it has been created. */
export interface ChatDraftView {
  key: string; draft: Record<string, string | null>; ready: boolean; gaps: Record<string, string>; request: { id: number; code: string } | null;
  /** RT-1688: existing requests this open draft may repeat. */
  similar?: Array<ChatRequestRef & { similarity: number }>;
}
/** What a confirm did (RT-1690): `request` is the last one created, `requests` all those this call created. */
export interface ChatConfirmResult {
  request: RequestDetail; session_id: number; requests?: ChatRequestRef[]; drafts?: ChatDraftView[];
  failed?: Array<{ key: string; error: string }>; drive_error?: string; capability?: ChatCapability; reply?: string;
}
/** Which draft a create_request confirm files: one by key, every ready one, or (neither) the first ready one. */
export interface ChatConfirmTarget { attachmentIds?: string[]; draftKey?: string; all?: boolean }
export type ChatAction = 'create_request' | 'comment_own_request' | 'attach_own_request' | 'request_capability';
export interface ChatSessionView {
  id: number; user_email: string; user_name: string; messages: IntakeMessage[]; request_id: number | null; request_code: string | null; created_at: string;
  requests?: ChatRequestRef[]; drafts?: ChatDraftView[];
}

export interface AiMetricRow {
  kind: 'triage' | 'intake' | 'brief' | 'ops' | 'accept' | 'improve' | 'customer' | 'health' | 'lesson' | 'assist' | 'report' | 'goal'; calls: number; input_tokens: number; cache_read_tokens: number; cache_write_tokens: number;
  hit_ratio: number; cost_usd: number; list_cost_usd: number; saving: number;
}
interface ReviewProjectStats { project_id: string; reviewed: number; passed: number; first_round: number; avg_rounds: number | null }
export interface ReviewStats extends Omit<ReviewProjectStats, 'project_id'> { by_project: ReviewProjectStats[] }
interface EffortProject { project_id: string; delivered: number; median_minutes: number | null; avg_rounds: number | null }
export interface EffortStats extends Omit<EffortProject, 'project_id'> { by_project: EffortProject[] }
/** RT-0670: outcome of cloud work by the model route the hub gave it. */
export interface RouteStatRow { tier: string; model: string; delivered: number; reviewed: number; first_round: number; avg_minutes: number | null }
/** RT-0701: one API key's credit, spend in its current cycle and the date it resets. */
export interface KeyBudgetView {
  slot: number; cap_usd: number; spent_usd: number; remaining_usd: number; reset_day: number; cycle_start: string;
  reset_at: string; days_left: number; day_limit_usd: number; day_spent_usd: number; week_limit_usd: number;
  week_spent_usd: number; exhausted: boolean;
}
export interface AiMetrics { days: number; rows: AiMetricRow[]; total: AiMetricRow | null; reviews: ReviewStats; effort?: EffortStats; routes?: RouteStatRow[]; keys?: KeyBudgetView[] }

/** Customer registry (RT-0321). */
type Confidence = 'confirmed' | 'high' | 'low';
interface CustomerLink { project_id: string; tenant_id: string; tenant_name: string }
export interface CustomerSummary { id: string; name: string; org: string; aliases: string[]; status: 'draft' | 'confirmed'; kind: string; province: string; links: CustomerLink[] }
export interface FieldSource { source: string; confidence: Confidence; by: string; at: string }
export interface Customer extends Omit<CustomerSummary, 'kind' | 'province'> {
  profile: Record<string, unknown>;
  sources: Record<string, FieldSource>;
  updated_at: string;
  updated_by: string;
}
export interface EnrichResult { customer: Customer; filled: string[]; kept: string[]; searches: number }

/** A signed evidence bundle (RT-0517). */
export interface EvidenceBundle {
  id: string; kind: 'deploy' | 'delivery'; project_id: string; requests: Array<{ id: number; code: string }>;
  commit_sha: string; created_by: string; created_at: string; digest: string; key_id: string;
  envelope: { payloadType: string; payload: string; signatures: Array<{ keyid: string; sig: string }> };
  statement: { subject?: Array<{ name: string; digest: Record<string, string> }>; predicateType?: string; predicate?: Record<string, unknown> };
  public_key: { x: string; kid: string } | null; verified: boolean; has_sbom: boolean;
}

/** RT-0524: a stored weekly report; `rows` are the numbers rendered by the hub, `narrative` the prose. */
export interface WeeklyReportView {
  id: number; week: string; audience: string; org: string; narrative: string; prose_source: 'ai' | 'template';
  created_at: string; sent_at: string | null; sent_via: string; rows: [string, string][];
}
/** RT-0524: a closed request's value estimate with its calculation. */
export interface RequestValueView {
  id: number; code: string; title: string; status: string; closed_at: string; hours_saved: number; incidents_avoided: number;
  revenue_protected_vnd: number; method: string; model_version: number;
}

/** A read-once owner toast (RT-0866): what happened and the runbook's one line of what to do. */
export interface OwnerAlert {
  id: number; request_id: number; playbook: string; tier: 'owner' | 'high' | 'info'; phase: 'handling' | 'action' | 'done';
  title: string; body: string; runbook: string; created_at: string;
}

export const api = {
  evidence: (id: string) => call<EvidenceBundle>('GET', `/evidence/${encodeURIComponent(id)}`),
  aiMetrics: () => call<AiMetrics>('GET', '/metrics/ai'),
  flow: () => call<FlowReport>('GET', '/metrics/flow'),
  slo: () => call<SloReport>('GET', '/slo'),
  simulateSlo: (project: string) => call<SloSimulation>('POST', '/slo/simulate', { project }),
  autonomy: (project: string) => call<AutonomyReport>('GET', `/metrics/autonomy${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  growth: (project: string) => call<GrowthReport>('GET', `/metrics/growth${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  weeklyReports: () => call<WeeklyReportView[]>('GET', '/metrics/weekly-reports'),
  requestValues: () => call<RequestValueView[]>('GET', '/metrics/value'),
  lessons: (project: string) => call<LessonBook>('GET', `/metrics/lessons${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  performance: (filter: { from?: string; to?: string; project?: string }) => {
    const query = new URLSearchParams(Object.entries(filter).filter(([, v]) => v) as [string, string][]).toString();
    return call<PerformanceReport>('GET', `/metrics/performance${query ? `?${query}` : ''}`);
  },
  projectTenants: (id: string, signal?: AbortSignal) => call<{ available: boolean; reason?: 'unreachable' | 'off' | 'forbidden'; tenants: { tenant_id: string; name: string }[] }>('GET', `/projects/${encodeURIComponent(id)}/tenants`, undefined, signal),
  transcribe: (audio: Blob) => call<{ text: string }>('POST', '/intake/transcribe', audio),
  /** A chat turn; files travel as multipart (fields session_id, text, repeated "file") so the assistant reads them (RT-1690). */
  chatTurn: (sessionId: number | null, text: string, files: File[] = []) => {
    if (files.length === 0) return call<ChatTurnResult>('POST', '/chat/turn', { session_id: sessionId, text });
    const form = new FormData();
    if (sessionId !== null) form.append('session_id', String(sessionId));
    form.append('text', text);
    files.forEach((file) => form.append('file', file));
    return call<ChatTurnResult>('POST', '/chat/turn', form);
  },
  chatConfirm: (sessionId: number, action: ChatAction, target: ChatConfirmTarget = {}) =>
    call<ChatConfirmResult>('POST', '/chat/confirm', {
      session_id: sessionId, action, attachment_ids: target.attachmentIds ?? [],
      ...(target.draftKey !== undefined ? { draft_key: target.draftKey } : {}), ...(target.all ? { all: true } : {}),
    }),
  chatSession: (id: number) => call<ChatSessionView>('GET', `/chat/sessions/${id}`),
  devices: () => call<Device[]>('GET', '/admin/devices'),
  deviceLink: (label: string) => call<{ url: string; expires_hours: number }>('POST', '/admin/device-links', { label }),
  revokeDevice: (id: number) => call<Device[]>('POST', `/admin/devices/${id}/revoke`),
  customers: (q: string) => call<CustomerSummary[]>('GET', `/customers${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  customer: (id: string) => call<Customer>('GET', `/customers/${encodeURIComponent(id)}`),
  saveCustomer: (body: Record<string, unknown>) => call<Customer>('POST', '/customers', body),
  enrichCustomer: (body: { id?: string; name?: string; website?: string; org?: string }) => call<EnrichResult>('POST', '/customers/enrich', body),
  myData: () => call<MyData>('GET', '/me/data'),
  requestDeletion: (note: string) => call<{ request: PrivacyRequest; created: boolean }>('POST', '/me/data/deletion', { note }),
  privacyRequests: () => call<PrivacyRequest[]>('GET', '/admin/privacy-requests'),
  closePrivacyRequest: (id: number, note: string) => call<PrivacyRequest>('POST', `/admin/privacy-requests/${id}/close`, { note }),
  pushKey: () => call<{ key: string | null }>('GET', '/push/key'),
  pushSubscribe: (subscription: PushSubscriptionJSON) => call<{ subscribed: true }>('POST', '/push/subscribe', subscription),
  pushUnsubscribe: (endpoint: string) => call<{ removed: number }>('DELETE', '/push/subscribe', { endpoint }),
  pushTest: () => call<{ sent: number; removed: number; failed: number }>('POST', '/push/test', {}),
  ownerAlerts: () => call<OwnerAlert[]>('GET', '/owner-alerts'),
  ownerAlertsOpen: () => call<number[]>('GET', '/owner-alerts/open'),
  ownerAlertsSeen: (ids: number[]) => call<{ seen: number }>('POST', '/owner-alerts/seen', { ids }),
  roadmap: () => call<Roadmap>('GET', '/roadmap'),
  assist: (id: number, kind: AssistKind, question?: string) =>
    call<RequestAssistResult>('POST', `/requests/${id}/assist`, question === undefined ? { kind } : { kind, question }),
  today: () => call<TodayView>('GET', '/today'),
  refreshToday: () => call<TodayView>('POST', '/today/refresh', {}),
  editToday: (code: string, action: 'up' | 'down' | 'dismiss') => call<TodayView>('POST', '/today/edit', { code, action }),
  machines: () => call<SyncDevices>('GET', '/devices'),
  enrolCode: () => call<{ code: string; expires_at: string; command: string }>('POST', '/devices/enrol-code', {}),
  decideMachine: (id: string, action: 'approve' | 'reject' | 'revoke') =>
    call<SyncDevice & { outcome: string }>('POST', `/devices/${encodeURIComponent(id)}/${action}`, {}),
  clearRecovery: () => call<{ recovery_set: false }>('DELETE', '/devices/recovery'),
  me: () => call<Me>('GET', '/me'),
  projects: (all = false) => call<ProjectDto[]>('GET', `/projects${all ? '?all=1' : ''}`),
  requests: () => call<RequestSummary[]>('GET', '/requests'),
  requestCounts: () => call<{ status: Status; waiting_on: string; n: number }[]>('GET', '/requests/counts'),
  requestsPage: (filter: {
    org?: string; project?: string; type?: string; q?: string; tenant?: string; states?: string; cursor?: string; limit?: number;
    priority?: string; updated_days?: number; terms?: string[];
  }) => {
    const params = new URLSearchParams({ limit: String(filter.limit ?? 50) });
    for (const key of ['org', 'project', 'type', 'q', 'tenant', 'states', 'cursor', 'priority'] as const) if (filter[key]) params.set(key, filter[key]);
    if (filter.updated_days) params.set('updated_days', String(filter.updated_days));
    if (filter.terms?.length) params.set('terms', filter.terms.map((t) => t.replaceAll('|', ' ')).join('|'));
    return call<{ items: RequestSummary[]; next_cursor: string | null }>('GET', `/requests?${params}`);
  },
  parseSearch: (text: string) => call<SearchParse>('POST', '/search/parse', { text }),
  views: () => call<SavedView[]>('GET', '/me/views'),
  saveView: (name: string, query: string) => call<SavedView>('POST', '/me/views', { name, query }),
  deleteView: (id: number) => call<void>('DELETE', `/me/views/${id}`),
  request: (id: number) => call<RequestDetail>('GET', `/requests/${id}`),
  forecast: (id: number) => call<{ forecast: ForecastDto | null }>('GET', `/requests/${id}/forecast`),
  create: (body: unknown) => call<RequestDetail>('POST', '/requests', body),
  update: (id: number, body: unknown) => call<RequestDetail>('PUT', `/requests/${id}`, body),
  delivery: (id: number, body: unknown) => call<RequestDetail>('PATCH', `/requests/${id}/delivery`, body),
  act: (id: number, body: unknown, keepalive = false) => call<RequestDetail>('POST', `/requests/${id}/actions`, body, undefined, keepalive),
  /** RT-1440: what the acceptance form asks for and the evidence the hub gathered. */
  acceptForm: (id: number) => call<AcceptFormDto>('GET', `/requests/${id}/accept-form`),
  /** RT-1473: every delivered request with why it still waits for acceptance (owner and agent). */
  acceptanceBlockers: () => call<AcceptanceBlockerReport[]>('GET', '/acceptance-blockers'),
  setPriority: (id: number, priority: string, keepalive = false) => call<RequestDetail>('PATCH', `/requests/${id}/priority`, { priority }, undefined, keepalive),
  setUnblocker: (id: number, unblocker: boolean) => call<RequestDetail>('PATCH', `/requests/${id}/unblocker`, { unblocker }),
  setRequiresImac: (id: number, requiresImac: boolean) => call<RequestDetail>('PATCH', `/requests/${id}/requires-imac`, { requires_imac: requiresImac }),
  investigation: (id: number, body: unknown) => call<RequestDetail>('POST', `/requests/${id}/investigation`, body),
  /** An offered answer by index, or a typed "other" answer (RT-0553). */
  answer: (id: number, answer: number | string) =>
    call<RequestDetail>('POST', `/requests/${id}/answer`, typeof answer === 'number' ? { index: answer } : { text: answer }),
  overrideAccept: (id: number, body: { check_id: number; index: number; decision: AcceptOverrideDecision; note: string }) =>
    call<RequestDetail>('POST', `/requests/${id}/accept-overrides`, body),
  passAudit: (id: number) => call<RequestDetail>('POST', `/requests/${id}/audit`, {}),
  comment: (id: number, body: unknown, keepalive = false) => call<RequestDetail>('POST', `/requests/${id}/comments`, body, undefined, keepalive),
  addTask: (id: number, body: unknown) => call<RequestDetail>('POST', `/requests/${id}/tasks`, body),
  updateTask: (taskId: number, body: unknown) => call<RequestDetail>('PATCH', `/tasks/${taskId}`, body),
  logWork: (id: number, body: unknown) => call<WorkLogDto>('POST', `/requests/${id}/work-logs`, body),
  upload: (id: number, file: File, forComment: boolean) => {
    const form = new FormData();
    form.append('file', file);
    return call<AttachmentDto>('POST', `/requests/${id}/attachments${forComment ? '?for=comment' : ''}`, form);
  },
  removeFile: (fileId: string) => call<void>('DELETE', `/attachments/${fileId}`),
  invoices: () => call<InvoiceRow[]>('GET', '/invoices'),
  issueInvoice: (month: string, replace: boolean) => call<InvoiceRow>('POST', `/invoices/${month}${replace ? '?replace=1' : ''}`, {}),
  sendInvoice: (month: string) => call<{ sent: number; failed: number }>('POST', `/invoices/${month}/send`, {}),
  costMonths: (org?: string) => call<string[]>('GET', `/costs${org ? `?org=${encodeURIComponent(org)}` : ''}`),
  costMonth: (month: string, org?: string) => call<CostMonth>('GET', `/costs/${month}${org ? `?org=${encodeURIComponent(org)}` : ''}`),
  users: () => call<UserDto[]>('GET', '/admin/users'),
  saveUser: (body: unknown) => call<UserDto[]>('PUT', '/admin/users', body),
  saveProject: (body: unknown) => call<ProjectDto[]>('PUT', '/admin/projects', body),
  approvalPolicy: (project: string) => call<ApprovalPolicyDto>('GET', `/projects/${encodeURIComponent(project)}/approval-policy`),
  saveApprovalPolicy: (project: string, body: Pick<ApprovalPolicyDto, 'enabled' | 'tiers' | 'max_hours' | 'exclude_types'>) =>
    call<ApprovalPolicyDto>('PUT', `/projects/${encodeURIComponent(project)}/approval-policy`, body),
  library: () => call<LibraryIndex>('GET', '/library'),
  libraryOverview: (project: string) => call<LibraryOverview>('GET', `/library/${encodeURIComponent(project)}/overview`),
  libraryTenants: (project: string, query = '') =>
    call<{ tenants: LibraryTenant[]; next_cursor: string | null }>('GET', `/library/${encodeURIComponent(project)}/tenants${query ? `?query=${encodeURIComponent(query)}` : ''}`),
  libraryAccounts: (project: string, scope: 'platform' | 'tenant', tenantId = '') =>
    call<{ accounts: LibraryAccount[] }>('GET', `/library/${encodeURIComponent(project)}/accounts?scope=${scope}${tenantId ? `&tenant_id=${encodeURIComponent(tenantId)}` : ''}`),
  libraryAction: (project: string, body: LibraryActionInput) => call<LibraryActionResult>('POST', `/library/${encodeURIComponent(project)}/actions`, body),
  onboardingSchema: (project: string) => call<{ steps: OnboardingStep[] }>('GET', `/library/${encodeURIComponent(project)}/onboarding/schema`),
  onboardingList: (project: string) => call<{ onboardings: OnboardingSummary[] }>('GET', `/library/${encodeURIComponent(project)}/onboarding`),
  onboardingState: (project: string, id: string) =>
    call<OnboardingState>('GET', `/library/${encodeURIComponent(project)}/onboarding/${encodeURIComponent(id)}`),
  onboardingStep: (project: string, body: OnboardingStepInput) => call<OnboardingResult>('POST', `/library/${encodeURIComponent(project)}/onboarding`, body),
  libraryAudit: (project = '') => call<LibraryAuditRow[]>('GET', `/library/audit${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  librarySessions: () => call<SessionPerson[]>('GET', '/library/sessions'),
  libraryPeople: () => call<AccessPeople>('GET', '/library/people'),
  libraryPerson: (email: string) => call<AccessPersonDetail>('GET', `/library/people/${encodeURIComponent(email)}`),
  libraryTrustLink: (email: string) => call<TrustLink>('POST', '/library/people/trust-link', { email }),
  libraryRevokeSessions: (body: { email: string; reason: string }) => call<{ ok: true; audit_id: number }>('POST', '/library/sessions/revoke', body),
  stepUp: () => call<StepUpState>('GET', '/library/stepup'),
  stepUpSendCode: () => call<{ sent: true; expires_at: string }>('POST', '/library/stepup/code', {}),
  stepUpVerifyCode: (code: string) => call<StepUpState>('POST', '/library/stepup/code/verify', { code }),
  passkeyOptions: () => call<Record<string, unknown>>('POST', '/library/stepup/passkey/options', {}),
  passkeyVerify: (response: unknown) => call<StepUpState>('POST', '/library/stepup/passkey', { response }),
  passkeyRegisterOptions: () => call<Record<string, unknown>>('POST', '/library/stepup/passkey/register/options', {}),
  passkeyRegister: (response: unknown, label: string) => call<StepUpState>('POST', '/library/stepup/passkey/register', { response, label }),
  orgs: () => call<OrgDto[]>('GET', '/admin/orgs'),
  saveOrg: (body: unknown) => call<OrgDto[]>('PUT', '/admin/orgs', body),
};

export const invoiceUrl = (month: string, download = false): string => `/api/invoices/${month}${download ? '?download=1' : ''}`;
export const fileUrl = (id: string, download = false): string => `/api/attachments/${id}${download ? '?download=1' : ''}`;

/** Lesson book (RT-0507): one lesson per reopen, AI send-back or stall fix; a pattern on 3 requests files a fix. */
interface LessonPattern {
  project_id: string; pattern: string; hits: number; fix_request_id: number | null; first_at: string; last_at: string; title: string; rule: string;
}
export interface Lesson {
  id: number; request_id: number; code: string; project_id: string; source: 'reopen' | 'sendback' | 'health_fix'; pattern: string;
  title: string; cause: string; rule: string; target: 'rule' | 'brief' | 'health_check' | 'code'; model: string; cost_usd: number; created_at: string;
}
export interface LessonBook { patterns: LessonPattern[]; lessons: Lesson[]; week_cost_usd: number }

/** Autonomy board (RT-0505): six metrics per ISO week; definitions come from the server. */
interface AutonomyWait { hours: number; count: number; mean_hours: number | null }
/** Demo growth loop (RT-1407): mirrors getDemoScorecards (demoScoreRun.ts), aiGrowth (aiGrowth.ts) and DemoGrowthConfig. */
export type DemoDimension = 'design_system' | 'ux_flows' | 'function' | 'a11y' | 'perf';
interface DemoTrendWeek {
  week: string; score: number | null; delta: number | null; unmeasured: boolean; weakest: DemoDimension | null; pages: number; pages_ok: number;
  dimensions: Record<DemoDimension, number | null>; filed: string[]; scored_at: string;
}
export interface DemoProjectTrend {
  project: string; trend: DemoTrendWeek[];
  summary: { latest: number | null; delta: number | null; best: number | null; worst: number | null; weeks: number };
  latest: { week: string; domain: string; notes: Record<DemoDimension, string[]>; benchmarks: Array<{ id: string; title: string; source: string; covers: string[] }> } | null;
}
export interface AiGrowthWeekView {
  week: string; finished: number; ai_finished: number; ai_share_pct: number | null; first_pass: { clean: number; of: number; pct: number | null };
  cost: { ai_vnd_per_rt: number | null; usd_per_rt: number | null }; recurring_defects: { count: number; items: Array<{ request: string; repeats: string; title: string }> };
  escaped_defects: number;
}
export interface GrowthReport {
  config: { paused: boolean; filing_paused: boolean; scoring_paused: boolean; crawl_paused: boolean; rts_per_project_week: number; max_open: number; file_below: number; weak_share: number; model_weekly_usd: number };
  unreadable: string | null;
  scorecards: { rubric: { dimensions: Record<DemoDimension, number> }; projects: DemoProjectTrend[] };
  ai: { weeks: AiGrowthWeekView[]; change: { ai_finished: number | null; first_pass_pct: number | null; ai_vnd_per_rt: number | null; recurring_defects: number | null } };
}
/** Mirrors ProjectSloRow in src/services/projectSlo.ts (RT-1167). */
interface SloMeasure { probes: number; availability: number | null; p95_ms: number | null; error_rate: number | null; error_source: 'logs' | 'probes' | null; log_lines: number }
export interface SloRow {
  project_id: string; name: string; targets: { availability: number; p95_ms: number; error_rate: number }; week: string;
  state: 'no_data' | 'ok' | 'warn' | 'exhausted'; d7: SloMeasure; week_measure: SloMeasure;
  consumed: { availability: number; latency: number; errors: number; max: number };
  blocked: boolean; block_since: string; reliability_request: string; simulated: boolean;
}
export interface SloReport { generated_at: string; rows: SloRow[]; last_simulation: { project: string; at: string; blocked: boolean; held_requests: number; state: string; consumed: number } | null }
export interface SloSimulation { project: string; blocked: boolean; held_requests: number; after: SloRow; before: SloRow }

export interface AutonomyMetrics {
  mttr: { n: number; mean_hours: number | null; median_hours: number | null };
  rework: { closed: number; reopened: number; sent_back: number; rate: number | null };
  waiting: Record<'owner' | 'partner' | 'hub' | 'scheduled', AutonomyWait>;
  lead_time: { n: number; median_hours: number | null; p90_hours: number | null };
  ai_cost: { closed: number; ai_cost_vnd: number; per_completed_vnd: number | null; ai_usage_usd: number | null; usd_per_completed: number | null };
  self_accept: { deliveries: number; direct_complete: number; ai_acceptor: number; ai_accepted: number; rate: number | null };
}
/** Last 7 days for the "Hôm nay" tiles (RT-0862): mirrors FlowReport in src/services/autonomyMetrics.ts. */
export interface FlowReport { days: number; start: string; end: string; metrics: AutonomyMetrics; needs_info_hours: number }
export interface AutonomyReport {
  project: string | null;
  weeks: { week: string; start: string; end: string; byProject: Record<string, AutonomyMetrics>; all: AutonomyMetrics }[];
  definitions: { id: string; label: string; how: string }[];
}

/** RT-1473 (ADR 0156): one blocker of a delivered request; waivable = an owner waiver (waive_acceptance_line) may cover it. */
export type AcceptanceBlockerKind =
  | 'owner_hold' | 'waiting_owner' | 'ai_check_missing' | 'ai_check_no_verdict' | 'gate_line' | 'partner_check' | 'stored_check_failing' | 'partner_replied';
interface AcceptanceBlocker { kind: AcceptanceBlockerKind; detail: string; line?: number; waivable: boolean }
export interface AcceptanceBlockerReport { request_id: string; title: string; project: string; delivered_at: string; blockers: AcceptanceBlocker[]; ready: boolean }
