import { AppError, forbidden, invalid } from '../env';
import {
  INVESTIGATION_STAGES, INVESTIGATION_STAGE_LABELS, STATUS_LABELS, requestCode, resumeText,
  type InvestigationDto, type InvestigationStage, type RequestDetail, type Status,
} from '../shared';
import { assertReleasedToAgent, eventStmt, isStaff, stamp, type Ctx } from './context';
import { notify } from './notify';
import { getRequest, loadRow } from './requests';

/** An investigation can be reported on while the request is still being worked. */
const OPEN: readonly Status[] = ['approved', 'in_progress', 'needs_info'];
const DAY_MS = 86_400_000;
/** An ETA a little in the past is a clock skew, not a mistake; one beyond this horizon is not an estimate. */
const ETA_GRACE_MS = 10 * 60_000;
const ETA_HORIZON_DAYS = 90;

export interface InvestigationInput {
  stage?: unknown; findings?: unknown; impact?: unknown; workaround?: unknown; customer_message?: unknown; eta?: unknown;
}

function field(raw: InvestigationInput, key: keyof InvestigationInput, max: number, required: boolean): string {
  const value = typeof raw[key] === 'string' ? (raw[key] as string).trim() : '';
  if (required && !value) throw invalid(`Thiếu ${key}.`, { [key]: 'Bắt buộc.' });
  if (value.length > max) throw invalid(`${key} tối đa ${max} ký tự.`, { [key]: `Tối đa ${max} ký tự.` });
  return value;
}

/** The ETA as an ISO instant; it must lie ahead, within ETA_HORIZON_DAYS. */
export function parseEta(value: unknown, now: number): string {
  const ms = typeof value === 'string' && value.trim() ? Date.parse(value.trim()) : Number.NaN;
  if (Number.isNaN(ms)) throw invalid('eta phải là thời điểm ISO, ví dụ 2026-11-18T15:00:00+07:00.', { eta: 'Thời điểm không hợp lệ.' });
  if (ms < now - ETA_GRACE_MS) throw invalid('Thời gian dự kiến đã qua.', { eta: 'Phải ở tương lai.' });
  if (ms > now + ETA_HORIZON_DAYS * DAY_MS) throw invalid(`Thời gian dự kiến quá ${ETA_HORIZON_DAYS} ngày.`, { eta: 'Quá xa.' });
  return new Date(ms).toISOString();
}

/** The calendar day of an instant in Vietnam time, as YYYY-MM-DD. */
function vnDay(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

/** The update as plain text, for the e-mail: what happened, what to do meanwhile, when it ends. */
export function investigationText(update: Pick<InvestigationDto, 'stage' | 'findings' | 'impact' | 'workaround' | 'customer_message' | 'eta'>): string {
  const lines = [`Tình trạng: ${INVESTIGATION_STAGE_LABELS[update.stage]}`, `Dự kiến xử lý xong: ${resumeText(update.eta)}`, '', 'Kết quả điều tra:', update.findings];
  if (update.impact) lines.push('', 'Ảnh hưởng:', update.impact);
  if (update.workaround) lines.push('', 'Cách tạm thời trong lúc chờ:', update.workaround);
  if (update.customer_message) lines.push('', 'Thông báo có thể gửi khách hàng:', update.customer_message);
  return lines.join('\n');
}

/**
 * Records what an investigation found so far (ADR 0021) and tells the requester at once, with the expected time of
 * resolution, so they can answer their own customer before the fix lands. The ETA also becomes the planned date,
 * held by hand so the scheduler does not move it.
 */
export async function reportInvestigation(ctx: Ctx, id: number, raw: InvestigationInput): Promise<RequestDetail> {
  if (!isStaff(ctx)) throw forbidden();
  const row = await loadRow(ctx, id);
  assertReleasedToAgent(ctx, row);
  if (!OPEN.includes(row.status as Status)) {
    throw new AppError(409, 'WRONG_STATUS', `${requestCode(id)} đang "${STATUS_LABELS[row.status as Status]}": không cập nhật điều tra được.`);
  }
  const stage = raw.stage as InvestigationStage;
  if (!INVESTIGATION_STAGES.includes(stage)) throw invalid('stage không hợp lệ.', { stage: INVESTIGATION_STAGES.join(', ') });
  const now = Date.now();
  const update = {
    stage,
    findings: field(raw, 'findings', 4000, true),
    impact: field(raw, 'impact', 2000, false),
    workaround: field(raw, 'workaround', 2000, false),
    customer_message: field(raw, 'customer_message', 2000, true),
    eta: parseEta(raw.eta, now),
  };
  const at = stamp();
  const db = ctx.env.DB;
  await db.batch([
    db.prepare(
      `INSERT INTO investigations (request_id, stage, findings, impact, workaround, customer_message, eta, author, author_kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, update.stage, update.findings, update.impact, update.workaround, update.customer_message, update.eta, ctx.actor.name, ctx.actor.kind, at),
    db.prepare("UPDATE requests SET planned_date = ?, planned_by = 'manual', updated_at = ? WHERE id = ?").bind(vnDay(update.eta), at, id),
    eventStmt(ctx, id, 'investigation', `${INVESTIGATION_STAGE_LABELS[update.stage]} · dự kiến ${resumeText(update.eta)}`, at),
  ]);
  console.info(JSON.stringify({ event: 'investigation_reported', request: id, stage: update.stage, eta: update.eta, by: ctx.actor.id }));
  notify(
    ctx, id,
    `Cập nhật điều tra ${requestCode(id)}: ${INVESTIGATION_STAGE_LABELS[update.stage]}, dự kiến xong ${resumeText(update.eta)}`,
    investigationText(update),
  );
  return getRequest(ctx, id);
}
