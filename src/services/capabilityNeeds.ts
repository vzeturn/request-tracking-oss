import { AppError, forbidden, invalid, nowIso } from '../env';
import { isDevPhase } from './devPhase';
import { requestCode } from '../shared';
import { redact } from './evidence';
import { eventStmt, isStaff, type Ctx } from './context';
import { notify } from './notify';
import { loadRow } from './requests';
import { setWaiting } from './workflow';
import { TRUSTED_AGENTS } from './cloudPass';
import { HUB_SUPPLIER, supplyFromKits } from './capabilityAutoSupply';
import type { Fetcher } from './flyMint';
import { liveMachines } from './fleet';
import { tierOf, validateAsk, type DecisionAsk } from './decisionAsk';
import { askOwner, hubDecides } from './decisions';
import { autonomyPause } from './autonomyPause';

/**
 * Capability supply, one mechanism for every project. A session (cloud or iMac) that lacks a key or a key file does not
 * park its request on a person: it names what it needs (request_capability) and the request waits on the hub with no
 * blocker. The iMac watcher reads the open needs of all projects each round, supplies each one it has a source for into
 * the project's cloud kit (a secret by name, a file into the kit's bundle) and resolves it; when the last need of a
 * request is supplied the wait clears and the cloud takes the request again. A need no source has does not go to the
 * owner (owner order 24/11, ADR 0121): the request moves to the iMac and is scheduled to resume in a few minutes, and the
 * AI creates the key itself with the admin keys the kits already hold (Cloudflare, Fly, DB/console admin), storing it
 * with set_cloud_kit merge. Only when the same name of the same request comes back unavailable a second time (a true
 * loop) is the owner asked, as a one-tap question. Values never pass through here: a need carries a name, a path and a
 * hint, never a secret.
 */

export type NeedKind = 'secret' | 'file';
export type NeedStatus = 'open' | 'supplied' | 'unavailable';
export interface NeedInput { kind?: unknown; name?: unknown; hint?: unknown; why?: unknown }
export interface CapabilityNeed {
  id: number; request_id: number; code: string; project_id: string; kind: NeedKind; name: string; hint: string; why: string;
  status: NeedStatus; note: string; created_by: string; created_at: string; resolved_at: string | null;
}

/** Marks a hub wait opened for needs (no blocker), so the supplier knows the request may resume once they are met. */
export const NEED_PREFIX = '[chờ cấp năng lực]';
const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
/** How soon a request whose need no source has resumes on the iMac to create the key itself. */
const PROVISION_RESUME_MS = 2 * 60_000;
/** A path inside the kit's bundle: relative, no "..", no backslash, like "repo/android/upload-keystore.jks". */
const BUNDLE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._\/-]{1,200}$/;
const MAX_ITEMS = 10;

const supplierOnly = (ctx: Ctx): void => {
  if (ctx.actor.kind !== 'owner' && !TRUSTED_AGENTS.includes(ctx.actor.id)) throw forbidden('Only the owner, the iMac or a cloud session supplies capabilities.');
};

function cleanItem(raw: NeedInput): { kind: NeedKind; name: string; hint: string; why: string } {
  const kind = raw.kind === 'file' ? 'file' : raw.kind === 'secret' ? 'secret' : null;
  const name = String(raw.name ?? '').trim();
  // A need names a key and where it lives, never its value: anything key-shaped is masked before it is stored or shown.
  const hint = redact(String(raw.hint ?? '').trim().slice(0, 500));
  const why = redact(String(raw.why ?? '').trim().slice(0, 500));
  if (!kind) throw invalid('kind must be "secret" or "file".');
  if (kind === 'secret' && !SECRET_NAME.test(name)) throw invalid(`Secret name ${name || '(empty)'} must be upper snake case.`);
  if (kind === 'file' && !BUNDLE_PATH.test(name)) {
    throw invalid(`File ${name || '(empty)'} must be a relative path inside the kit bundle, e.g. repo/android/upload-keystore.jks.`);
  }
  if (why.length < 5) throw invalid(`Say why ${name} is needed (why, at least 5 characters).`);
  return { kind, name, hint, why };
}

/** Records what a request lacks and parks it on the hub; needs already open for the same name are not repeated. */
export async function requestCapabilities(
  ctx: Ctx, id: number, items: unknown, fetcher: Fetcher = fetch,
): Promise<{ code: string; open: CapabilityNeed[]; supplied: Record<string, string>; waiting_on: '' | 'hub' | 'owner' }> {
  if (!isStaff(ctx)) throw forbidden();
  const row = await loadRow(ctx, id);
  if (row.status !== 'in_progress') throw new AppError(409, 'WRONG_STATUS', 'Only work under way can ask for a capability.');
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) throw invalid(`items: 1 to ${MAX_ITEMS} needs.`);
  const clean = items.map((item) => cleanItem(item as NeedInput));
  const at = nowIso();
  const db = ctx.env.DB;
  await db.batch(clean.map((item) => db.prepare(
    `INSERT INTO capability_needs (request_id, project_id, kind, name, hint, why, created_by, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
       SELECT 1 FROM capability_needs WHERE request_id = ? AND kind = ? AND name = ? AND status = 'open')`,
  ).bind(id, row.project_id, item.kind, item.name, item.hint, item.why, ctx.actor.id, at, id, item.kind, item.name)));
  // RT-0482: what another project's kit already holds is copied at once, without waiting for the iMac.
  const supplied = await supplyFromKits(ctx.env, String(row.project_id), (await needsOf(ctx, id)).filter((need) => need.kind === 'secret').map((need) => need.name), fetcher);
  if (Object.keys(supplied).length) {
    await db.batch(Object.entries(supplied).map(([name, project]) => db.prepare(
      "UPDATE capability_needs SET status = 'supplied', note = ?, resolved_at = ? WHERE request_id = ? AND kind = 'secret' AND name = ? AND status = 'open'",
    ).bind(`${HUB_SUPPLIER}: từ kit dự án ${project}`, at, id, name)));
  }
  const open = await needsOf(ctx, id);
  if (open.length === 0) {
    await eventStmt(ctx, id, 'capability_supplied', `Hub đã cấp vào kit: ${Object.keys(supplied).join(', ')}; làm tiếp ngay`, at).run();
    return { code: requestCode(id), open, supplied, waiting_on: '' };
  }
  // RT-0781/0956: even with no watcher running the owner is not asked: the need waits on the hub and the iMac
  // (or a cloud session with the project's CLOUDFLARE_API_TOKEN / FLY_API_TOKEN) provisions it when it is back.
  const note = `${NEED_PREFIX} ${open.map((need) => need.name).join(', ')}: iMac tự cấp vào kit rồi AI làm tiếp.`.slice(0, 2000);
  await db.batch([
    db.prepare("UPDATE requests SET waiting_on = 'hub', waiting_note = ?, waiting_until = '', waiting_options = '', waiting_blocked_by = NULL, updated_at = ? WHERE id = ?")
      .bind(note, at, id),
    eventStmt(ctx, id, 'waiting', `Chờ AI hub bổ sung năng lực: ${note}`, at),
  ]);
  notify(ctx, id, `${ctx.actor.name}: chờ cấp năng lực`, note, { callOwner: false, level: 'routine' });
  // The ask still gets its one card (RT-0864), posted already decided: the iMac supplies it, nobody is called.
  const names = open.map((need) => need.name);
  await hubDecides(ctx, id, 'capability', needAsk(id, open, [
    { label: 'iMac tự cấp vào kit', description: 'Watcher iMac đang chạy: tìm nguồn rồi cấp vào kit dự án.', risk: 'low', recommended: true },
    { label: 'Hỏi chủ dự án', description: 'Dừng chờ chủ dự án cấp tay.', risk: 'medium', recommended: false },
  ]), { missing: names }, { tier: 'hub', reason: 'watcher iMac đang chạy và tự cấp được vào kit' });
  return { code: requestCode(id), open, supplied, waiting_on: 'hub' };
}

type NeedShape = Pick<CapabilityNeed, 'name' | 'why' | 'kind'>;

/** The decision ask for missing keys or key files: names and reasons only, never a value. */
function needAsk(id: number, needs: NeedShape[], options: DecisionAsk['options']): DecisionAsk {
  const names = needs.map((need) => need.name).join(', ');
  return validateAsk({
    question: `Cấp ${names} vào kit dự án?`,
    header: 'Cấp khoá',
    options,
    multiSelect: false,
    analysis: {
      need: needs.map((need) => `${need.kind === 'file' ? 'tệp' : 'khoá'} ${need.name}`).join(', '),
      why: needs.map((need) => need.why).join('; '),
      impactIfNo: `${requestCode(id)} không làm được phần cần ${names}; AI chỉ làm phần còn lại.`,
    },
  });
}

/** No source has the need: the owner answers on the decision card ("Đã cấp" is something only a person can do). */
async function askOwnerForNeeds(ctx: Ctx, id: number, needs: NeedShape[], note: string): Promise<void> {
  const ask = needAsk(id, needs, [
    { label: 'Đã cấp, làm tiếp', description: 'Anh đã đưa khoá/tệp vào kit dự án; AI làm tiếp ngay.', risk: 'low', recommended: true },
    { label: 'Bỏ phần cần năng lực này, làm phần còn lại', description: 'AI bỏ phần cần khoá và ghi rõ phần bỏ.', risk: 'medium', recommended: false },
  ]);
  const tier = tierOf(ask, note, (await autonomyPause(ctx.env)).paused);
  const reason = tier.tier === 'owner' ? tier.reason : 'chỉ chủ dự án cấp được khoá không kit nào có';
  await askOwner(ctx, id, 'capability', ask, { missing: needs.map((need) => need.name) }, { tier: 'owner', reason }, note);
}

const shape = (row: Record<string, unknown>): CapabilityNeed => ({
  id: Number(row.id), request_id: Number(row.request_id), code: requestCode(Number(row.request_id)), project_id: String(row.project_id),
  kind: row.kind as NeedKind, name: String(row.name), hint: String(row.hint), why: String(row.why), status: row.status as NeedStatus,
  note: String(row.note), created_by: String(row.created_by), created_at: String(row.created_at), resolved_at: (row.resolved_at as string) ?? null,
});

async function needsOf(ctx: Ctx, requestId: number): Promise<CapabilityNeed[]> {
  const { results } = await ctx.env.DB.prepare("SELECT * FROM capability_needs WHERE request_id = ? AND status = 'open' ORDER BY id")
    .bind(requestId).all<Record<string, unknown>>();
  return results.map(shape);
}

/** Open needs of every project, oldest first, for the supplier's round. */
export async function listCapabilityNeeds(ctx: Ctx, status: NeedStatus = 'open', limit = 100): Promise<CapabilityNeed[]> {
  supplierOnly(ctx);
  const { results } = await ctx.env.DB.prepare('SELECT * FROM capability_needs WHERE status = ? ORDER BY id LIMIT ?')
    .bind(status, Math.min(Math.max(limit, 1), 500)).all<Record<string, unknown>>();
  return results.map(shape);
}

/** The scheduled-wait note that hands a need no source has back to the AI to create (ADR 0121). */
export const provisionNote = (name: string, devPhase = false): string =>
  `Không có sẵn nguồn cho ${name}: AI tự tạo bằng quyền quản trị đã có (CLOUDFLARE_API_TOKEN, FLY_API_TOKEN, khoá admin DB/console ` +
  'trong kit) rồi ghi vào kit bằng set_cloud_kit merge; không hỏi chủ dự án (RT-0416, RT-0451).' +
  (devPhase ? ' Giai đoạn phát triển (RT-1065): phiên cloud tự làm, không chuyển iMac; khoá quản trị ở kit dự án khác đọc bằng ' +
    'cloud_secrets project_id=<dự án đó>; khoá tạm đặt hạn ngắn nhất đủ dùng và ghi rõ là khoá tạm.' : '');

/**
 * No source has the need, for the first time on this request: the AI creates it itself. The request is marked
 * stays with the cloud (RT-1072: no requires_imac, the cloud makes it), and scheduled to resume in two minutes with the note saying what to make;
 * the decision card is posted already decided, like the hub wait in requestCapabilities.
 */
async function provisionYourself(ctx: Ctx, need: CapabilityNeed, source: string): Promise<void> {
  // RT-1072: the cloud creates the key itself with the admin keys in the kit, in every phase; the request stays with the cloud.
  const devPhase = await isDevPhase(ctx.env);
  await hubDecides(ctx, need.request_id, 'capability', needAsk(need.request_id, [need], [
    { label: 'AI tự tạo rồi ghi vào kit', description: 'Dùng khoá quản trị sẵn có trong kit (Cloudflare, Fly, admin DB/console).', risk: 'low', recommended: true },
    { label: 'Hỏi chủ dự án', description: 'Dừng chờ chủ dự án cấp tay.', risk: 'medium', recommended: false },
  ]), { missing: [need.name] }, { tier: 'hub', reason: `không nguồn nào có (${source || 'không có gợi ý'}) nhưng AI tạo được bằng quyền quản trị sẵn có (RT-0416, RT-0451)` });
  await setWaiting(ctx, need.request_id, {
    waiting_on: 'scheduled', note: provisionNote(need.name, devPhase), resume_at: new Date(Date.now() + PROVISION_RESUME_MS).toISOString(),
  });
}

/**
 * Closes one need. Supplied: once the request has no open need left and still waits on them, the wait clears and the
 * work continues (the cloud dispatcher takes it). Unavailable: no source has it, so the AI creates it itself
 * (provisionYourself: iMac, resume in two minutes); only when the same name of the same request was already unavailable
 * before (the AI could not make it either) does the owner get one question that says so.
 */
export async function resolveCapabilityNeed(
  ctx: Ctx, needId: number, outcome: unknown, note: unknown,
): Promise<{ need: CapabilityNeed; resumed: boolean; asked_owner: boolean; ai_provisions: boolean }> {
  supplierOnly(ctx);
  if (outcome !== 'supplied' && outcome !== 'unavailable') throw invalid('outcome must be "supplied" or "unavailable".');
  const text = redact(String(note ?? '').trim().slice(0, 1000));
  const at = nowIso();
  const done = await ctx.env.DB.prepare(
    "UPDATE capability_needs SET status = ?, note = ?, resolved_at = ? WHERE id = ? AND status = 'open'",
  ).bind(outcome, text, at, needId).run();
  const row = await ctx.env.DB.prepare('SELECT * FROM capability_needs WHERE id = ?').bind(needId).first<Record<string, unknown>>();
  if (!row) throw new AppError(404, 'NOT_FOUND', `No capability need ${needId}.`);
  const need = shape(row);
  if ((done.meta.changes ?? 0) === 0) return { need, resumed: false, asked_owner: false, ai_provisions: false };
  const request = await loadRow(ctx, need.request_id);
  const waitingOnNeeds = request.status === 'in_progress' && request.waiting_on === 'hub' && request.waiting_blocked_by === null;
  if (!waitingOnNeeds) return { need, resumed: false, asked_owner: false, ai_provisions: false };
  if (outcome === 'unavailable') {
    const before = await ctx.env.DB.prepare(
      "SELECT 1 AS hit FROM capability_needs WHERE request_id = ? AND kind = ? AND name = ? AND status = 'unavailable' AND id <> ? LIMIT 1",
    ).bind(need.request_id, need.kind, need.name, need.id).first();
    if (!before) {
      await provisionYourself(ctx, need, text);
      return { need, resumed: false, asked_owner: false, ai_provisions: true };
    }
    await askOwnerForNeeds(ctx, need.request_id, [need],
      `Thiếu ${need.kind === 'file' ? 'tệp' : 'khóa'} ${need.name} (${need.why}). Lần thứ hai không có nguồn: AI đã được giao tự tạo ` +
        `bằng quyền quản trị sẵn có mà vẫn thiếu (lặp lại). Lần này: ${text || need.hint || 'không có gợi ý'}. ` +
        'Anh cấp vào kit dự án rồi chọn "Đã cấp", hoặc bỏ phần cần nó.');
    return { need, resumed: false, asked_owner: true, ai_provisions: false };
  }
  if ((await needsOf(ctx, need.request_id)).length > 0) return { need, resumed: false, asked_owner: false, ai_provisions: false };
  const supplied = await ctx.env.DB.prepare(
    "SELECT name FROM capability_needs WHERE request_id = ? AND status = 'supplied' AND resolved_at >= ? ORDER BY id",
  ).bind(need.request_id, request.updated_at).all<{ name: string }>();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE requests SET waiting_on = '', waiting_note = '', waiting_until = '', updated_at = ? WHERE id = ? AND waiting_on = 'hub'")
      .bind(at, need.request_id),
    eventStmt(ctx, need.request_id, 'resumed', `Đã cấp năng lực: ${supplied.results.map((r) => r.name).join(', ') || need.name}; AI làm tiếp`, at),
  ]);
  return { need, resumed: true, asked_owner: false, ai_provisions: false };
}
