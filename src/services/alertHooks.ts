import { forbidden, invalid, notFound, safeEqual, type Env } from '../env';
import { TERMINAL_STATUSES, requestCode, type Status } from '../shared';
import type { Ctx } from './context';
import { createRequest } from './requests';
import { addComment } from './workflow';
import { activeMuteFor } from './signalMutes';
import { raiseOwnerAlert } from './ownerAlerts';
import { startRunbook } from './runbooks';
import { fingerprintOf, mergeKeyOf, normalizeSignal } from './alertKeys';

/**
 * Alert intake (RT-0269, ADR 0046; RT-0484, ADR 0070). A product posts its operational alerts to
 * `/hooks/alerts/<project>/<key>`, either in the Discord webhook format it already speaks (switching is only a change of
 * URL) or as plain JSON `{severity, title, text, tenant}`. The hub opens an incident request for every warning or
 * critical alert (one per fingerprint while that request is open; repeats count on it) and a cloud session settles it.
 * Since RT-0484 the hub is the only place alerts go: nothing is forwarded to Discord. Info alerts are only logged.
 * The hub's signal sweep (signalSweep.ts) files what it finds on the projects' consoles through the same path.
 * RT-0728: fingerprints of one cause (same kind + object + tenant, alertKeys.ts) fold onto one row, and a row whose
 * condition stayed quiet for the window is closed by alertLifecycle.ts; a recurrence reopens it here.
 */

export const MAX_BODY = 64 * 1024;
/** New incidents a project may open per day; beyond it alerts are only logged, so a storm cannot bury the queue. */
export const DAILY_INCIDENTS = 20;
/** Repeats of an open incident add a comment at most this often; the count is kept on every repeat. */
export const COMMENT_GAP_MS = 60 * 60_000;
/** An incident claimed by a request still being created; repeats meanwhile only count. */
const CLAIM_MS = 2 * 60_000;
const ALERTS: Ctx['actor'] = { kind: 'agent', id: 'system:alerts', name: 'Cảnh báo vận hành', source: 'mcp' } as Ctx['actor'];

export type AlertSeverity = 'critical' | 'warning' | 'info';
export interface ParsedAlert {
  severity: AlertSeverity; title: string; text: string; tenant: string;
  /** Signal sweep only (RT-0574): stable "<tool>/<problem>" key; one incident per project + signal, whatever the title. */
  signal?: string;
  /** Signal sweep only: the open incident the judge says this is, honoured only when it is one of this project's. */
  sameAs?: number;
}

// Kept here for the existing importers; the key functions live in alertKeys.ts since RT-0728.
export { fingerprintOf, normalizeSignal };
export interface AlertOutcome { request: string | null; created: boolean; note: string }

async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Issue (or rotate) a project's alert hook. The key is shown once in the returned URL and only its hash is kept. */
export async function setAlertHook(ctx: Ctx, projectId: string, now = Date.now()): Promise<{ url: string }> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const project = await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(projectId).first();
  if (!project) throw invalid(`Unknown project ${projectId}.`);
  const key = newKey();
  // forward_cipher stays empty: the hub no longer forwards alerts to Discord (RT-0484).
  await ctx.env.DB.prepare(
    `INSERT INTO alert_hooks (project_id, key_hash, forward_cipher, updated_by, updated_at) VALUES (?, ?, '', ?, ?)
     ON CONFLICT (project_id) DO UPDATE SET key_hash = excluded.key_hash, forward_cipher = '',
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  ).bind(projectId, await sha256(key), ctx.actor.id, new Date(now).toISOString()).run();
  return { url: `${ctx.env.PUBLIC_URL}/hooks/alerts/${projectId}/${key}` };
}

const stripMarks = (line: string): string => line.replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim();

/** Reads a Discord webhook body: its content plus every embed's title, description and fields. */
export function alertText(payload: unknown): string {
  const body = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof body.title === 'string' && body.title.trim()) {
    // Plain JSON signal: {severity, title, text, tenant}.
    const severity = typeof body.severity === 'string' && body.severity.trim() ? body.severity.trim().toUpperCase() : 'WARNING';
    parts.push(`[${severity}] ${body.title.trim()}`);
    for (const key of ['text', 'detail', 'message']) if (typeof body[key] === 'string') parts.push(body[key] as string);
    if (typeof body.tenant === 'string' && body.tenant.trim()) parts.push(`tenant: ${body.tenant.trim()}`);
  }
  if (typeof body.content === 'string') parts.push(body.content);
  for (const embed of Array.isArray(body.embeds) ? body.embeds : []) {
    const e = (embed && typeof embed === 'object' ? embed : {}) as Record<string, unknown>;
    for (const key of ['title', 'description']) if (typeof e[key] === 'string') parts.push(e[key] as string);
    for (const field of Array.isArray(e.fields) ? e.fields : []) {
      const f = (field && typeof field === 'object' ? field : {}) as Record<string, unknown>;
      if (typeof f.name === 'string' || typeof f.value === 'string') parts.push(`${String(f.name ?? '')}: ${String(f.value ?? '')}`);
    }
  }
  return parts.join('\n').trim();
}

/** Severity, title and tenant of an alert. "**[CRITICAL] Title**" is the products' convention; anything else is a warning. */
export function parseAlert(text: string): ParsedAlert {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const first = stripMarks(lines[0] ?? '');
  const tagged = /^(?:\S+\s+)?\[(critical|error|fatal|warning|warn|info|notice)\]\s*(.*)$/i.exec(first);
  const tag = tagged?.[1]?.toLowerCase() ?? '';
  const severity: AlertSeverity = ['critical', 'error', 'fatal'].includes(tag) ? 'critical' : ['info', 'notice'].includes(tag) ? 'info' : 'warning';
  const title = (tagged ? tagged[2]! : first).trim() || 'Cảnh báo không có tiêu đề';
  const tenant = /(?:^|\n)\s*tenant:\s*(\S+)/i.exec(text)?.[1] ?? '';
  return { severity, title, text, tenant };
}

interface Incident { fingerprint: string; request_id: number; count: number; first_at: string; last_comment_at: string; merged_into: string }

/** A recurrence makes the row active again: a closed (quiet, resolved) row reopens, a folded row stands on its own. */
const REOPEN = "closed_at = '', closed_reason = '', merged_into = ''";

const lookup = (env: Env, projectId: string, fp: string) =>
  env.DB.prepare('SELECT fingerprint, request_id, count, first_at, last_comment_at, merged_into FROM alert_incidents WHERE project_id = ? AND fingerprint = ?')
    .bind(projectId, fp).first<Incident>();

/**
 * Points fingerprint `fp` at the row `canon` (RT-0728): alerts under `fp` count on that row from now on. A new `fp` gets
 * a pointer row (count 0, its alerts count on `canon`); an existing one keeps its history and only gains the pointer,
 * and rows that pointed at it follow to `canon`, so a pointer is always one hop.
 */
async function foldInto(env: Env, projectId: string, fp: string, mergeKey: string, canon: string, requestId: number, at: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO alert_incidents (project_id, fingerprint, request_id, count, first_at, last_at, last_comment_at, merge_key, merged_into, closed_at, closed_reason)
       VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 'merged')
       ON CONFLICT (project_id, fingerprint) DO UPDATE SET merged_into = excluded.merged_into, closed_at = excluded.closed_at, closed_reason = 'merged'`,
    ).bind(projectId, fp, requestId, at, at, at, mergeKey, canon, at),
    env.DB.prepare('UPDATE alert_incidents SET merged_into = ? WHERE project_id = ? AND merged_into = ?').bind(canon, projectId, fp),
  ]);
}

/**
 * The row this alert counts on (RT-0728). Its own fingerprint first (followed when it was folded into another row);
 * a fingerprint seen for the first time folds onto the newest row with the same merge key (alert kind + object +
 * tenant), so a reworded title, another id or time in it, does not open a second row for one cause.
 */
async function resolveRow(env: Env, projectId: string, a: ParsedAlert, at: string): Promise<{ fp: string; known: Incident | null }> {
  const own = fingerprintOf(a);
  const found = await lookup(env, projectId, own);
  if (found?.merged_into) {
    const target = await lookup(env, projectId, found.merged_into);
    // The target was a claim released after a failed request: this row stands on its own again.
    return target ? { fp: target.fingerprint, known: target } : { fp: own, known: found };
  }
  if (found) return { fp: own, known: found };
  const key = mergeKeyOf(a);
  if (key === own) return { fp: own, known: null }; // a signal: its fingerprint already is its key
  // The row whose incident is still open first, so the alert lands on that request instead of reopening a closed one.
  const canon = await env.DB.prepare(
    `SELECT a.fingerprint, a.request_id FROM alert_incidents a LEFT JOIN requests r ON r.id = a.request_id
     WHERE a.project_id = ? AND a.merge_key = ? AND a.merged_into = ''
     ORDER BY CASE WHEN r.status IS NOT NULL AND r.status NOT IN (${TERMINAL_STATUSES.map(() => '?').join(',')}) THEN 0 ELSE 1 END,
       a.last_at DESC, a.fingerprint LIMIT 1`,
  ).bind(projectId, key, ...TERMINAL_STATUSES).first<{ fingerprint: string; request_id: number }>();
  if (!canon) return { fp: own, known: null };
  await foldInto(env, projectId, own, key, canon.fingerprint, canon.request_id, at);
  console.info(JSON.stringify({ event: 'alert_merged', project: projectId, into: canon.fingerprint.slice(0, 120), via: 'merge_key' }));
  return { fp: canon.fingerprint, known: await lookup(env, projectId, canon.fingerprint) };
}

const openStatus = async (env: Env, id: number): Promise<boolean> => {
  const status = await env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(id).first<Status>('status');
  return Boolean(status) && !TERMINAL_STATUSES.includes(status!);
};

const fence = (text: string): string => '```\n' + text.replace(/```/g, "'''").slice(0, 3000) + '\n```';

function incidentBody(projectId: string, projectName: string, a: ParsedAlert, previous: string) {
  const critical = a.severity === 'critical';
  return {
    project_id: projectId,
    type: 'bug',
    severity: critical ? 'critical' : 'major',
    priority: critical ? 'urgent' : 'high',
    title: `Cảnh báo ${projectName}: ${a.title}`.slice(0, 150),
    description:
      `Hệ thống ${projectName} tự gửi cảnh báo ${critical ? 'nghiêm trọng' : ''} và hub mở yêu cầu này để xử lý tận gốc.`.replace('  ', ' ') +
      `${previous ? ` Cảnh báo cùng loại trước đó: ${previous} (đã đóng), nay tái diễn.` : ''}\n\nNội dung cảnh báo:\n${fence(a.text)}\n\n` +
      'Cần: tìm nguyên nhân gốc, khắc phục cho khách hàng bị ảnh hưởng, sửa để không tái diễn (hoặc chỉnh ngưỡng nếu cảnh báo sai), ' +
      'rồi kiểm tra trên hệ thống đang chạy rằng cảnh báo đã hết.',
    current_behavior: `Cảnh báo: ${a.title}${a.tenant ? ` (tenant ${a.tenant})` : ''}.`,
    expected_behavior: 'Nguyên nhân được xử lý, khách hàng không còn bị ảnh hưởng và cảnh báo không tái diễn.',
    location: `Cảnh báo vận hành tự động của ${projectName}`,
    environment: 'Production',
    affected_scope: a.tenant ? `Tenant ${a.tenant}; kiểm tra thêm các tenant khác cùng cấu hình.` : 'Xác định khi điều tra.',
  };
}

async function claim(env: Env, projectId: string, fp: string, mergeKey: string, known: Incident | null, nowIso: string): Promise<boolean> {
  if (known) {
    const done = await env.DB.prepare(
      `UPDATE alert_incidents SET request_id = 0, count = 1, first_at = ?, last_at = ?, last_comment_at = ?, ${REOPEN}
       WHERE project_id = ? AND fingerprint = ? AND request_id = ? AND first_at = ?`,
    ).bind(nowIso, nowIso, nowIso, projectId, fp, known.request_id, known.first_at).run();
    return (done.meta.changes ?? 0) > 0;
  }
  const done = await env.DB.prepare(
    `INSERT INTO alert_incidents (project_id, fingerprint, request_id, count, first_at, last_at, last_comment_at, merge_key)
     VALUES (?, ?, 0, 1, ?, ?, ?, ?) ON CONFLICT (project_id, fingerprint) DO NOTHING`,
  ).bind(projectId, fp, nowIso, nowIso, nowIso, mergeKey).run();
  return (done.meta.changes ?? 0) > 0;
}

/**
 * Points this fingerprint at an open incident of the same project (RT-0574): the judge named it as the same problem,
 * e.g. one filed under a title fingerprint before signals had keys. Ignored unless that request is an open incident of
 * this project, so a judge cannot attach alerts to an arbitrary request. Since RT-0728 the fingerprint folds onto the
 * incident's row (one row per cause) instead of becoming a second row that counts on its own.
 */
async function aliasTo(env: Env, projectId: string, fp: string, mergeKey: string, requestId: number, at: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT fingerprint, merged_into FROM alert_incidents WHERE project_id = ? AND request_id = ?
     ORDER BY CASE WHEN merged_into = '' THEN 0 ELSE 1 END, last_at DESC LIMIT 1`,
  ).bind(projectId, requestId).first<{ fingerprint: string; merged_into: string }>();
  if (!row || !(await openStatus(env, requestId))) return false;
  const canon = row.merged_into || row.fingerprint;
  if (canon !== fp) await foldInto(env, projectId, fp, mergeKey, canon, requestId, at);
  return true;
}

export interface OpenIncident { project: string; requestId: number; signal: string; title: string }

/**
 * Open incidents of these projects, one line per request (signal key when it has one), for the signal judge (RT-0574).
 * Every request still open is listed, whatever its alert rows say (RT-0728: a row closed by the quiet window or folded
 * onto another row does not hide its open incident from the judge), so the judge keeps naming the same problem with the
 * same key and same_as; the key may come from a folded row.
 */
export async function openIncidents(env: Env, projects: string[]): Promise<OpenIncident[]> {
  if (!projects.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT a.project_id, a.fingerprint, a.request_id, r.title FROM alert_incidents a JOIN requests r ON r.id = a.request_id
     WHERE a.request_id > 0 AND r.status NOT IN (${TERMINAL_STATUSES.map(() => '?').join(',')})
       AND a.project_id IN (${projects.map(() => '?').join(',')}) ORDER BY a.request_id DESC LIMIT 60`,
  ).bind(...TERMINAL_STATUSES, ...projects).all<{ project_id: string; fingerprint: string; request_id: number; title: string }>();
  const byRequest = new Map<number, OpenIncident>();
  for (const r of results) {
    const signal = r.fingerprint.startsWith('signal:') ? r.fingerprint.slice(7) : '';
    const seen = byRequest.get(r.request_id);
    if (!seen || (!seen.signal && signal)) byRequest.set(r.request_id, { project: r.project_id, requestId: r.request_id, signal, title: r.title });
  }
  return [...byRequest.values()];
}

/** Opens or counts the incident of one alert. Returns the request code, or null when none is opened. */
async function fileIncident(env: Env, defer: Ctx['defer'], projectId: string, a: ParsedAlert, now: number): Promise<{ request: string | null; created: boolean; note: string }> {
  const ctx: Ctx = { env, actor: ALERTS, defer };
  const at = new Date(now).toISOString();
  const mergeKey = mergeKeyOf(a);
  let { fp, known } = await resolveRow(env, projectId, a, at);
  if (a.sameAs && !(known && (known.request_id === 0 || (await openStatus(env, known.request_id))))
    && (await aliasTo(env, projectId, fingerprintOf(a), mergeKey, a.sameAs, at))) ({ fp, known } = await resolveRow(env, projectId, a, at));
  const inFlight = known && known.request_id === 0 && now - Date.parse(known.first_at) < CLAIM_MS;
  if (known && (inFlight || (known.request_id > 0 && (await openStatus(env, known.request_id))))) {
    const count = known.count + 1;
    const comment = known.request_id > 0 && now - Date.parse(known.last_comment_at) >= COMMENT_GAP_MS;
    // A recurrence of a row the quiet window closed reopens it on the same incident (RT-0728).
    await env.DB.prepare(`UPDATE alert_incidents SET count = ?, last_at = ?, last_comment_at = ?, ${REOPEN} WHERE project_id = ? AND fingerprint = ?`)
      .bind(count, at, comment ? at : known.last_comment_at, projectId, fp).run();
    if (comment) await addComment(ctx, known.request_id, { body: `Cảnh báo lặp lại (lần thứ ${count}, lúc ${at}):\n${fence(a.text)}` });
    return { request: known.request_id > 0 ? requestCode(known.request_id) : null, created: false, note: `repeat ${count}` };
  }
  const day = at.slice(0, 10);
  // New incidents of the day; a fingerprint folded onto another row is not one (RT-0728).
  const today = await env.DB.prepare("SELECT COUNT(*) AS n FROM alert_incidents WHERE project_id = ? AND first_at >= ? AND closed_reason <> 'merged'")
    .bind(projectId, day).first<{ n: number }>();
  if ((today?.n ?? 0) >= DAILY_INCIDENTS) {
    console.warn(JSON.stringify({ event: 'alert_incident_capped', project: projectId, fingerprint: fp }));
    return { request: null, created: false, note: 'daily incident cap reached; logged only' };
  }
  if (!(await claim(env, projectId, fp, mergeKey, known, at))) return { request: null, created: false, note: 'claimed by a parallel alert' };
  const project = await env.DB.prepare('SELECT name FROM projects WHERE id = ?').bind(projectId).first<{ name: string }>();
  const previous = known && known.request_id > 0 ? requestCode(known.request_id) : '';
  try {
    const detail = await createRequest(ctx, incidentBody(projectId, project?.name ?? projectId, a, previous), { ownerDirect: true });
    await env.DB.prepare('UPDATE alert_incidents SET request_id = ? WHERE project_id = ? AND fingerprint = ?').bind(detail.id, projectId, fp).run();
    console.info(JSON.stringify({ event: 'alert_incident_opened', project: projectId, request: detail.code, severity: a.severity }));
    // RT-1174: an incident with a runbook is healed by the hub first; the owner notice below comes from the run only when it fails.
    const runbook = await startRunbook(env, defer, { projectId, requestId: detail.id, severity: a.severity as 'critical' | 'warning', title: a.title, text: a.text }, now)
      .catch((error: unknown) => { console.error(JSON.stringify({ event: 'runbook_start_failed', request: detail.code, error: String(error) })); return null; });
    // RT-0866: a critical incident tells the owner the hub is on it (runbook #incident); a warning is handled silently.
    // The done toast comes from settleFinishedAlerts once the request is delivered.
    if (!runbook) {
      defer(raiseOwnerAlert(env, {
        playbook: a.severity === 'critical' ? 'incident_critical' : 'incident_warning',
        title: `${detail.code}: ${a.title}`.slice(0, 200), detail: projectId, requestId: detail.id, dedupe: `incident:${detail.id}`,
      }, now));
    }
    return { request: detail.code, created: true, note: 'opened' };
  } catch (error) {
    // Release the claim so the product's retry can open it. A row that existed before keeps its history (RT-0728):
    // it goes back to its previous request, now seen again; only a claim row made just now is removed.
    if (known) {
      await env.DB.prepare(
        'UPDATE alert_incidents SET request_id = ?, count = ?, first_at = ?, last_comment_at = ? WHERE project_id = ? AND fingerprint = ? AND request_id = 0',
      ).bind(known.request_id, known.count + 1, known.first_at, known.last_comment_at, projectId, fp).run();
    } else {
      await env.DB.prepare('DELETE FROM alert_incidents WHERE project_id = ? AND fingerprint = ? AND request_id = 0').bind(projectId, fp).run();
    }
    throw error;
  }
}

/** One alert from a product. Throws 404 for an unknown project or key, 400 for a body that is not an alert. */
export async function receiveAlert(env: Env, projectId: string, key: string, raw: string, defer: Ctx['defer'], now = Date.now()): Promise<AlertOutcome> {
  const hook = await env.DB.prepare('SELECT key_hash FROM alert_hooks WHERE project_id = ?').bind(projectId).first<{ key_hash: string }>();
  if (!hook || !safeEqual(await sha256(key), hook.key_hash)) throw notFound('Không có đường dẫn này.');
  if (raw.length > MAX_BODY) throw invalid('Alert body is larger than 64 KB.');
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw invalid('Alert body must be JSON: {severity, title, text, tenant} or a Discord webhook payload.');
  }
  const text = alertText(payload);
  if (!text) throw invalid('Alert has no title, content or embeds.');
  return fileAlert(env, defer, projectId, parseAlert(text), now);
}

/** Files one parsed alert, whoever raised it: the product's hook or the hub's own signal sweep. */
export async function fileAlert(env: Env, defer: Ctx['defer'], projectId: string, alert: ParsedAlert, now = Date.now()): Promise<AlertOutcome> {
  if (alert.severity === 'info') {
    console.info(JSON.stringify({ event: 'alert_info', project: projectId, title: alert.title.slice(0, 200) }));
    return { request: null, created: false, note: 'info: logged only' };
  }
  // A time-boxed mute on this tenant/branch (RT-0711): counted and logged, no incident and no repeat comment.
  const mute = await activeMuteFor(env, projectId, alert, now);
  if (mute) return { request: null, created: false, note: `muted by #${mute.id} until ${mute.expires_at}` };
  return fileIncident(env, defer, projectId, alert, now);
}
