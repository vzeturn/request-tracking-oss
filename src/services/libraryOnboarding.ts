import { AppError, invalid, nowIso } from '../env';
import type { Ctx } from './context';
import { redact } from './evidence';
import { LIBRARY_TOOLS, badAnswer, libraryChannel, str, strOrNull, visibleProject } from './library';
import { assertCanAct } from './libraryActions';
import { httpLibraryClient, type LibraryClient } from './libraryClient';
import { requireStepUp } from './stepup';

/**
 * Step-by-step customer onboarding for SaaS projects (ADR 0042). The project owns the steps, the draft and the
 * readiness checks; the hub draws the wizard, gates who may use it and audits every write. The hub keeps no field
 * values: drafts live in the project, and a temporary password from "finish" goes to the browser once.
 */

export const ONBOARDING_PER_HOUR = 60;
export const FIELD_TYPES = ['text', 'email', 'phone', 'url', 'number', 'date', 'select', 'textarea', 'checkbox', 'secret'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
export const ONBOARDING_OPS = ['save', 'finish', 'cancel'] as const;
export type OnboardingOp = (typeof ONBOARDING_OPS)[number];

export interface OnboardingField {
  id: string; label: string; type: FieldType; required: boolean; options: Array<{ value: string; label: string }>; hint: string; max: number | null;
}
export interface OnboardingStep { id: string; title: string; description: string; fields: OnboardingField[] }
export interface OnboardingSchema { steps: OnboardingStep[] }
export interface ReadinessCheck { id: string; label: string; ok: boolean; detail: string }
export type FieldValue = string | number | boolean;
export interface OnboardingState {
  onboarding_id: string; tenant_id: string | null; name: string; current_step: string; completed_steps: string[];
  values: Record<string, FieldValue>; readiness: ReadinessCheck[]; ready: boolean;
}
export interface OnboardingSummary { onboarding_id: string; name: string; current_step: string; updated_at: string; ready: boolean }
export interface StepResult {
  ok: boolean; audit_id: number; code?: string; message?: string; field_errors?: Record<string, string>; state?: OnboardingState;
  temp_password?: string; admin_login?: string; console_url?: string;
}

export const ID = /^[A-Za-z0-9_.:-]{1,100}$/;
export const KEY = /^[A-Za-z0-9_.-]{1,60}$/;
/** Never shown back even if a project sends it by mistake. */
const SECRET_KEY = /pass|secret|token|pin\b|otp|key$/i;
const objects = (value: unknown): Array<Record<string, unknown>> =>
  (Array.isArray(value) ? value : []).filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === 'object');

function fieldOf(raw: Record<string, unknown>): OnboardingField | null {
  const id = str(raw.id);
  if (!KEY.test(id)) return null;
  const type = (FIELD_TYPES as readonly string[]).includes(str(raw.type)) ? (str(raw.type) as FieldType) : 'text';
  const max = Number(raw.max);
  return {
    id, label: str(raw.label).slice(0, 120) || id, type, required: raw.required === true, hint: str(raw.hint).slice(0, 300),
    options: objects(raw.options).slice(0, 100).map((o) => ({ value: str(o.value).slice(0, 100), label: str(o.label).slice(0, 120) || str(o.value) }))
      .filter((o) => o.value !== ''),
    max: Number.isInteger(max) && max > 0 ? Math.min(max, 5000) : null,
  };
}

/** Only the contract's shape passes: ids are plain keys, labels are clipped, unknown field types become text. */
export function cleanSchema(raw: Record<string, unknown>): OnboardingSchema {
  if (!Array.isArray(raw.steps)) throw badAnswer();
  const steps = objects(raw.steps).slice(0, 20).map((s) => ({
    id: str(s.id), title: str(s.title).slice(0, 120), description: str(s.description).slice(0, 600),
    fields: objects(s.fields).slice(0, 40).map(fieldOf).filter((f): f is OnboardingField => f !== null),
  })).filter((s) => KEY.test(s.id));
  if (steps.length === 0) throw badAnswer();
  return { steps: steps.map((s) => ({ ...s, title: s.title || s.id })) };
}

function cleanValues(raw: unknown): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 200)) {
    if (!KEY.test(key) || SECRET_KEY.test(key)) continue;
    if (typeof value === 'string') out[key] = value.slice(0, 2000);
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
  }
  return out;
}

export function cleanState(raw: Record<string, unknown>): OnboardingState {
  const id = str(raw.onboarding_id);
  if (!ID.test(id)) throw badAnswer();
  const readiness = objects(raw.readiness).slice(0, 50).map((r) => ({
    id: str(r.id).slice(0, 60), label: str(r.label).slice(0, 200), ok: r.ok === true, detail: str(r.detail).slice(0, 500),
  }));
  return {
    onboarding_id: id, tenant_id: strOrNull(raw.tenant_id)?.slice(0, 100) ?? null, name: str(raw.name).slice(0, 200),
    current_step: str(raw.current_step).slice(0, 60),
    completed_steps: (Array.isArray(raw.completed_steps) ? raw.completed_steps : []).map(str).filter((s) => KEY.test(s)).slice(0, 20),
    values: cleanValues(raw.values), readiness,
    // "Ready" is the project's word, but never with a failing check in sight.
    ready: raw.ready === true && readiness.every((r) => r.ok),
  };
}

const onboardingIdOf = (value: unknown): string => {
  const id = typeof value === 'string' ? value.trim() : '';
  if (id && !ID.test(id)) throw invalid('Mã hồ sơ không hợp lệ.', { onboarding_id: 'Mã hồ sơ không hợp lệ.' });
  return id;
};

/** Drafts hold customer data, so even reading them is for the organisation's admins (and the owner). */
async function guard(ctx: Ctx, projectId: string) {
  const project = await visibleProject(ctx, projectId);
  await assertCanAct(ctx, project.org);
  return project;
}

export async function onboardingSchema(ctx: Ctx, projectId: string, client: LibraryClient = httpLibraryClient): Promise<OnboardingSchema> {
  await guard(ctx, projectId);
  return cleanSchema(await client.call(await libraryChannel(ctx, projectId, 'onboarding_schema'), LIBRARY_TOOLS.onboarding_schema, {}));
}

export async function onboardingList(ctx: Ctx, projectId: string, client: LibraryClient = httpLibraryClient): Promise<{ onboardings: OnboardingSummary[] }> {
  await guard(ctx, projectId);
  const raw = await client.call(await libraryChannel(ctx, projectId, 'onboarding_state'), LIBRARY_TOOLS.onboarding_state, {});
  if (!Array.isArray(raw.onboardings)) throw badAnswer();
  return {
    onboardings: objects(raw.onboardings).slice(0, 200).filter((o) => ID.test(str(o.onboarding_id))).map((o) => ({
      onboarding_id: str(o.onboarding_id), name: str(o.name).slice(0, 200), current_step: str(o.current_step).slice(0, 60),
      updated_at: str(o.updated_at).slice(0, 40), ready: o.ready === true,
    })),
  };
}

export async function onboardingState(ctx: Ctx, projectId: string, idRaw: string, client: LibraryClient = httpLibraryClient): Promise<OnboardingState> {
  await guard(ctx, projectId);
  const id = onboardingIdOf(idRaw);
  if (!id) throw invalid('Thiếu mã hồ sơ.');
  return cleanState(await client.call(await libraryChannel(ctx, projectId, 'onboarding_state'), LIBRARY_TOOLS.onboarding_state, { onboarding_id: id }));
}

export interface StepInput { op?: unknown; onboarding_id?: unknown; step_id?: unknown; values?: unknown; reason?: unknown }

function parseStep(input: StepInput) {
  const op = String(input.op ?? '') as OnboardingOp;
  if (!(ONBOARDING_OPS as readonly string[]).includes(op)) throw invalid('Thao tác không hợp lệ.', { op: 'Chọn thao tác.' });
  const onboardingId = onboardingIdOf(input.onboarding_id);
  if (op !== 'save' && !onboardingId) throw invalid('Thiếu mã hồ sơ.', { onboarding_id: 'Chọn hồ sơ.' });
  const stepId = typeof input.step_id === 'string' ? input.step_id.trim() : '';
  if (op === 'save' && !KEY.test(stepId)) throw invalid('Thiếu bước.', { step_id: 'Chọn bước.' });
  // Values go to the project as they are (secrets included); the hub only bounds their shape and never stores them.
  const values: Record<string, FieldValue> = {};
  if (input.values && typeof input.values === 'object' && !Array.isArray(input.values)) {
    for (const [key, value] of Object.entries(input.values as Record<string, unknown>).slice(0, 60)) {
      if (!KEY.test(key)) throw invalid('Tên trường không hợp lệ.');
      if (typeof value === 'string') values[key] = value.slice(0, 5000);
      else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') values[key] = value;
      else if (value !== null && value !== undefined) throw invalid(`Giá trị của ${key} không hợp lệ.`, { [key]: 'Giá trị không hợp lệ.' });
    }
  }
  const starting = op === 'save' && !onboardingId;
  const reasonText = typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : '';
  if (starting && reasonText.length < 5) throw invalid('Cần nêu lý do tạo khách hàng (ít nhất 5 ký tự).', { reason: 'Nêu lý do.' });
  const reason = reasonText || (op === 'save' ? `Lưu bước ${stepId}` : op === 'finish' ? 'Hoàn tất tạo khách hàng' : 'Huỷ hồ sơ tạo khách hàng');
  return { op, onboardingId, stepId, values, reason, starting };
}

const ACTION_OF: Record<OnboardingOp, string> = { save: 'onboarding_save', finish: 'onboarding_finish', cancel: 'onboarding_cancel' };

export async function runOnboardingStep(
  ctx: Ctx, projectId: string, sessionId: number | null, input: StepInput, ip: string, client: LibraryClient = httpLibraryClient,
): Promise<StepResult> {
  const project = await guard(ctx, projectId);
  const parsed = parseStep(input);
  const channel = await libraryChannel(ctx, projectId, 'onboarding_step');
  // Starting and finishing need a fresh step-up; the steps in between do not, so a long wizard is not interrupted.
  if (parsed.starting || parsed.op === 'finish') await requireStepUp(ctx, sessionId);
  const db = ctx.env.DB;
  const since = new Date(Date.now() - 3600_000).toISOString();
  const used = await db.prepare("SELECT COUNT(*) AS n FROM library_actions WHERE actor = ? AND created_at > ? AND action LIKE 'onboarding_%'")
    .bind(ctx.actor.id, since).first<{ n: number }>();
  if ((used?.n ?? 0) >= ONBOARDING_PER_HOUR) throw new AppError(429, 'RATE_LIMITED', `Tối đa ${ONBOARDING_PER_HOUR} lần lưu hồ sơ khách hàng mỗi giờ. Thử lại sau.`);
  const action = ACTION_OF[parsed.op];
  // The step id is the only detail kept: the values belong to the project.
  const audit = await db.prepare(
    `INSERT INTO library_actions (actor, org, project_id, scope, tenant_id, account_id, action, reason, result, ip, created_at)
     VALUES (?, ?, ?, 'tenant', ?, ?, ?, ?, 'pending', ?, ?) RETURNING id`,
  ).bind(ctx.actor.id, project.org, projectId, parsed.onboardingId, parsed.stepId, action, parsed.reason, ip.slice(0, 64), nowIso()).first<{ id: number }>();
  const auditId = audit!.id;
  const settle = (result: string, errorCode = '', onboardingId = parsed.onboardingId) => db.prepare(
    'UPDATE library_actions SET result = ?, error_code = ?, tenant_id = ? WHERE id = ?',
  ).bind(result, errorCode.slice(0, 60), onboardingId.slice(0, 100), auditId).run();
  const args: Record<string, unknown> = { op: parsed.op, actor: ctx.actor.id, reason: parsed.reason };
  if (parsed.onboardingId) args.onboarding_id = parsed.onboardingId;
  if (parsed.op === 'save') { args.step_id = parsed.stepId; args.values = parsed.values; }
  const secretValues = Object.values(parsed.values).filter((v): v is string => typeof v === 'string' && v.length >= 6);
  let raw: Record<string, unknown>;
  try {
    raw = await client.call(channel, LIBRARY_TOOLS.onboarding_step, args);
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'INTERNAL';
    await settle('failed', code);
    if (!(error instanceof AppError)) {
      console.error(JSON.stringify({ event: 'library_onboarding_failed', audit: auditId, error: redact(String(error), [channel.token, ...secretValues]) }));
    }
    throw error;
  }
  if (raw.ok !== true) {
    const code = str(raw.code).slice(0, 60) || 'REFUSED';
    await settle(code === 'UNSUPPORTED' ? 'unsupported' : 'failed', code);
    const fieldErrors: Record<string, string> = {};
    if (raw.field_errors && typeof raw.field_errors === 'object') {
      for (const [key, message] of Object.entries(raw.field_errors as Record<string, unknown>).slice(0, 60)) {
        if (KEY.test(key)) fieldErrors[key] = str(message).slice(0, 300);
      }
    }
    return { ok: false, audit_id: auditId, code, message: redact(str(raw.message).slice(0, 500), secretValues), field_errors: fieldErrors };
  }
  const tempPassword = typeof raw.temp_password === 'string' && raw.temp_password ? raw.temp_password : undefined;
  // A cancelled onboarding may come back without a state; everything else must carry one.
  const state = parsed.op === 'cancel' && !raw.onboarding_id ? undefined : cleanState(raw);
  const onboardingId = state?.onboarding_id ?? parsed.onboardingId;
  if (parsed.op === 'finish' && state && !state.ready) {
    await settle('failed', 'NOT_READY', onboardingId);
    return { ok: false, audit_id: auditId, code: 'NOT_READY', message: 'Dự án chưa xác nhận khách hàng sẵn sàng triển khai.', state };
  }
  await settle('ok', '', onboardingId);
  console.info(JSON.stringify({
    event: 'library_onboarding', audit: auditId, project: projectId, op: parsed.op, step: parsed.stepId, actor: ctx.actor.id,
    temp_password_issued: Boolean(tempPassword),
  }));
  if (parsed.starting || parsed.op !== 'save') notify(ctx, { id: projectId, name: project.name }, parsed.op, parsed.starting, state?.name || onboardingId, onboardingId, auditId);
  return {
    ok: true, audit_id: auditId, ...(state ? { state } : {}), ...(tempPassword ? { temp_password: tempPassword } : {}),
    ...(strOrNull(raw.admin_login) ? { admin_login: str(raw.admin_login).slice(0, 200) } : {}),
    ...(/^https:\/\//.test(str(raw.console_url)) ? { console_url: str(raw.console_url).slice(0, 500) } : {}),
  };
}

/** Start, finish and cancel only (not every saved step); never a field value or a password. */
function notify(
  ctx: Ctx, project: { id: string; name: string }, op: OnboardingOp, starting: boolean, name: string, onboardingId: string, auditId: number,
): void {
  const what = starting ? 'Bắt đầu tạo khách hàng' : op === 'finish' ? 'Hoàn tất tạo khách hàng' : 'Huỷ hồ sơ tạo khách hàng';
  const result = starting ? 'Đã mở hồ sơ, đang điền các bước' : op === 'finish' ? 'Sẵn sàng triển khai' : 'Đã huỷ hồ sơ';
  // A structured log line (the Discord notice was retired, ADR 0116); the audit row stays the record.
  console.info(JSON.stringify({
    event: 'library_onboarding_notice', project: project.id, onboarding: onboardingId, audit: auditId, actor: ctx.actor.id, what, result,
    name: name.slice(0, 120),
  }));
}
