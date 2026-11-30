import { hasApiKey } from '../ai/client';
import { AppError, forbidden, invalid, notFound, nowIso } from '../env';
import { tenantOf } from './projectTenants';
import {
  EDITABLE_STATUSES, INTERNAL_EVENT_KINDS, PRIORITIES, PRIORITY_LABELS, availableActions, readEvidence, requestCode, shownWaiting, validateRequestInput,
  type AttachmentDto, type CommentDto, type EventDto, type InvestigationDto, type InvestigationStage, type RequestDetail, type RequestInput, type RequestSummary,
  type IntakeState, type Status, type TaskDto, type TriageDto, type WorkLogDto,
} from '../shared';
import { notify } from './notify';
import { cloudPrepText, needsPhysicalMachine } from './cloudPrep';
import { publishEvent } from './eventBus';
import { loadAcceptReview } from './acceptReview';
import { readAutoEvidence } from './autoEvidence';
import { tellSlips } from './slipNotice';
import { assertReleasedToAgent, eventStmt, isStaff, scopedOrg, type Ctx } from './context';
import { FTS_ID_IN, endsInWord, ftsListMatch, isFtsError } from './requestSearchQuery';

type Row = Record<string, unknown>;

const SUMMARY_SQL = `
  SELECT r.*, p.name AS project_name, p.org AS project_org, COALESCE(o.name, p.org) AS org_name,
    (SELECT COUNT(*) FROM tasks t WHERE t.request_id = r.id AND t.status <> 'cancelled') AS tasks_total,
    (SELECT COUNT(*) FROM tasks t WHERE t.request_id = r.id AND t.status = 'done') AS tasks_done,
    b.title AS blocked_title, b.status AS blocked_status
  FROM requests r JOIN projects p ON p.id = r.project_id LEFT JOIN orgs o ON o.id = p.org
  LEFT JOIN requests b ON b.id = r.waiting_blocked_by`;

function toSummary(row: Row): RequestSummary {
  const id = row.id as number;
  return {
    id, code: requestCode(id),
    project_id: row.project_id as string, project_name: row.project_name as string,
    org: row.project_org as string, org_name: row.org_name as string,
    type: row.type as RequestSummary['type'], title: row.title as string,
    tenant_id: (row.tenant_id as string) ?? '', tenant_name: (row.tenant_name as string) ?? '',
    priority: row.priority as RequestSummary['priority'], severity: (row.severity as RequestSummary['severity']) ?? null,
    status: row.status as Status,
    requester_name: row.requester_name as string, requester_email: row.requester_email as string,
    desired_date: (row.desired_date as string) ?? null, planned_date: (row.planned_date as string) ?? null,
    planned_by: ((row.planned_by as string) ?? '') as RequestSummary['planned_by'],
    tasks_total: row.tasks_total as number, tasks_done: row.tasks_done as number,
    created_at: row.created_at as string, updated_at: row.updated_at as string,
    waiting_on: shownWaiting(row) as RequestSummary['waiting_on'], waiting_note: (row.waiting_note as string) ?? '', waiting_until: (row.waiting_until as string) ?? '',
    waiting_options: parseOptions(row.waiting_options),
    waiting_blocked_by: typeof row.waiting_blocked_by === 'number' && row.blocked_title != null
      ? { id: row.waiting_blocked_by, code: requestCode(row.waiting_blocked_by), title: row.blocked_title as string, status: row.blocked_status as Status }
      : null,
    self_checked: ((row.verification as string) ?? '') !== '', partner_check_needed: ((row.partner_check as string) ?? '') !== '',
    audit: ((row.audit as string) ?? '') as RequestSummary['audit'],
    claimed_by: (row.claimed_by as string) ?? '', claim_until: (row.claim_until as string) ?? '', claim_account: (row.claim_account as string) ?? '',
    requires_imac: Number(row.requires_imac ?? 0) === 1,
    fable_route: Number(row.requires_imac ?? 0) === 1 && Number(row.imac_pref ?? 0) === 5,
    unblocker: Number(row.unblocker ?? 0) === 1,
  };
}

/** The stored options of a waiting request; anything unreadable counts as none. */
export function parseOptions(value: unknown): string[] {
  if (typeof value !== 'string' || value === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch (error) {
    console.error(JSON.stringify({ event: 'waiting_options_unreadable', error: String(error) }));
    return [];
  }
}

/** `states` are tokens `status` or `status:waiting_on` (empty waiting_on = none) and match the way the tiles read a row; `tenant` is 'platform' or a tenant id. */
export interface ListFilter {
  status?: string[]; states?: string[]; project?: string; org?: string; type?: string; q?: string; tenant?: string;
  /** RT-0518 A4: one priority; requests changed in the last N days; synonyms of `q` (at most SEARCH_TERMS). */
  priority?: string; updated_days?: number; terms?: string[];
}

/** Synonyms of the typed words that a search accepts (RT-0518 A4), and the longest one. */
export const SEARCH_TERMS = 6;
const SEARCH_TERM_MAX = 40;
/** Newest comments of a request a search reads. */
const SEARCH_COMMENTS = 5;
const DAY_MS = 86_400_000;

/** The waiting_on a row shows: a scheduled wait held by a live cloud claim counts as none (same rule as shownWaiting). */
const SHOWN_WAIT_SQL = "CASE WHEN r.waiting_on = 'scheduled' AND r.claimed_by = 'cloud' AND r.claim_until > ? THEN '' ELSE COALESCE(r.waiting_on, '') END";

/** `rank` (only while searching) is 0 for a title (or code) hit and 1 for a description or comment hit. */
interface Built { where: string[]; binds: unknown[]; rank?: { sql: string; binds: unknown[] } }

const likeOf = (text: string): string => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * The search clauses (RT-0518 A4): the typed text and each synonym match the title, the description or one of the newest
 * comments (internal ones only for the owner and the agent); a code or number also matches by id prefix. Rank: title hits
 * first. Always parameterized, LIKE escaped, and added to the org scoping of listWhere, never instead of it.
 * RT-1688 (ADR 0174): with `fts`, the title and description part of every word that has a searchable token is answered
 * by the FTS5 index instead (accent-insensitive, all descriptive fields, solution and result included); a word without
 * one (only punctuation) and the comments keep their LIKE clauses.
 */
function searchClauses(ctx: Ctx, filter: ListFilter, fts: boolean): { match: string; binds: unknown[]; rank: { sql: string; binds: unknown[] } } | null {
  const words: string[] = [];
  // The text is matched as typed (a trailing space narrows the match); only the code check below trims it.
  const typed = filter.q && filter.q.trim() ? filter.q : undefined;
  if (typed) words.push(typed);
  const seen = new Set(words.map((w) => w.toLowerCase()));
  let added = 0;
  for (const raw of filter.terms ?? []) {
    const term = raw.replace(/\s+/g, ' ').trim().slice(0, SEARCH_TERM_MAX);
    if (term && !seen.has(term.toLowerCase()) && added < SEARCH_TERMS) { seen.add(term.toLowerCase()); words.push(term); added += 1; }
  }
  if (words.length === 0) return null;
  // The typed text is still being typed when it ends inside a word (its last token matches as a prefix); synonyms are whole words.
  const index = fts ? ftsListMatch(words.map((w, i) => ({ text: w, prefix: i === 0 && typed !== undefined && endsInWord(w) }))) : null;
  const internal = isStaff(ctx) ? '' : 'AND internal = 0 ';
  const titles: string[] = [];
  const titleBinds: unknown[] = [];
  const bodies: string[] = [];
  const bodyBinds: unknown[] = [];
  for (const [i, word] of words.entries()) {
    const like = likeOf(word);
    // The typed text may be a code (RT-0123) or a number: it also matches by id prefix.
    const id = i === 0 && typed ? /^(?:rt-?)?(\d+)$/i.exec(word.trim())?.[1] : undefined;
    // RT-0042 and 42 both mean id 42.
    if (id) { titles.push('CAST(r.id AS TEXT) LIKE ?'); titleBinds.push(`${Number(id)}%`); }
    if (!index?.used[i]) {
      titles.push("r.title LIKE ? ESCAPE '\\'"); titleBinds.push(like);
      bodies.push("r.description LIKE ? ESCAPE '\\'"); bodyBinds.push(like);
    }
    bodies.push(`EXISTS (SELECT 1 FROM comments c WHERE c.id IN (SELECT id FROM comments WHERE request_id = r.id ${internal}ORDER BY id DESC LIMIT ${SEARCH_COMMENTS}) AND c.body LIKE ? ESCAPE '\\')`);
    bodyBinds.push(like);
  }
  if (index) {
    titles.push(FTS_ID_IN); titleBinds.push(index.title);
    bodies.push(FTS_ID_IN); bodyBinds.push(index.all);
  }
  const titleSql = `(${titles.join(' OR ')})`;
  return {
    match: `(${titleSql} OR ${bodies.join(' OR ')})`,
    binds: [...titleBinds, ...bodyBinds],
    rank: { sql: `CASE WHEN ${titleSql} THEN 0 ELSE 1 END`, binds: titleBinds },
  };
}

/** The WHERE clauses of a list filter, org scoping included; `fts` false keeps the search on LIKE only. */
function listWhere(ctx: Ctx, filter: ListFilter, fts = true): Built {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (filter.status?.length) {
    where.push(`r.status IN (${filter.status.map(() => '?').join(',')})`);
    binds.push(...filter.status);
  }
  const org = scopedOrg(ctx);
  if (org !== null) { where.push('p.org = ?'); binds.push(org); }
  if (filter.org) { where.push('p.org = ?'); binds.push(filter.org); }
  if (filter.project) { where.push('r.project_id = ?'); binds.push(filter.project); }
  if (filter.type) { where.push('r.type = ?'); binds.push(filter.type); }
  if (filter.tenant) {
    if (filter.tenant === 'platform') where.push("COALESCE(r.tenant_id, '') = ''");
    else { where.push('r.tenant_id = ?'); binds.push(filter.tenant); }
  }
  if (filter.states?.length) {
    const parts: string[] = [];
    const now = nowIso();
    for (const token of filter.states) {
      const [status = '', waiting] = token.split(':');
      if (waiting === undefined) { parts.push('r.status = ?'); binds.push(status); }
      else { parts.push(`(r.status = ? AND ${SHOWN_WAIT_SQL} = ?)`); binds.push(status, now, waiting); }
    }
    where.push(`(${parts.join(' OR ')})`);
  }
  if (filter.priority) { where.push('r.priority = ?'); binds.push(filter.priority); }
  if (filter.updated_days && filter.updated_days > 0) {
    where.push('r.updated_at >= ?');
    binds.push(new Date(Date.now() - Math.min(filter.updated_days, 365) * DAY_MS).toISOString());
  }
  const search = searchClauses(ctx, filter, fts);
  if (search) { where.push(search.match); binds.push(...search.binds); return { where, binds, rank: search.rank }; }
  return { where, binds };
}

/**
 * Runs a list query with the search index and, when the index itself fails (dropped for an export, or an expression
 * FTS5 refuses), once more on the LIKE path (RT-1688). Any other error is the caller's.
 */
async function withSearchFallback<T>(run: (fts: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(true);
  } catch (error) {
    if (!isFtsError(error)) throw error;
    console.error(JSON.stringify({ event: 'request_search_fts_unavailable', where: 'list', error: String(error) }));
    return run(false);
  }
}

export async function listRequests(ctx: Ctx, filter: ListFilter): Promise<RequestSummary[]> {
  return withSearchFallback(async (fts) => {
    const { where, binds, rank } = listWhere(ctx, filter, fts);
    const sql = `${SUMMARY_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${rank ? `${rank.sql}, ` : ''}r.updated_at DESC, r.id DESC LIMIT 300`;
    const { results } = await ctx.env.DB.prepare(sql).bind(...binds, ...(rank?.binds ?? [])).all<Row>();
    return results.map(toSummary);
  });
}

export interface RequestCount { status: Status; waiting_on: string; n: number }

/** How many requests sit in each (status, shown waiting_on), within the caller's org scope: the tiles' numbers. */
export async function countRequests(ctx: Ctx): Promise<RequestCount[]> {
  const { where, binds } = listWhere(ctx, {});
  const sql = `SELECT r.status AS status, ${SHOWN_WAIT_SQL} AS waiting_on, COUNT(*) AS n
    FROM requests r JOIN projects p ON p.id = r.project_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY 1, 2`;
  const { results } = await ctx.env.DB.prepare(sql).bind(nowIso(), ...binds).all<RequestCount>();
  return results;
}

const PAGE_DEFAULT = 50;
const PAGE_MAX = 100;

function encodeCursor(updatedAt: string, id: number, rank?: number): string {
  return btoa(JSON.stringify(rank === undefined ? [updatedAt, id] : [updatedAt, id, rank])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeCursor(cursor: string): [string, number, number] {
  try {
    const padded = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const parsed: unknown = JSON.parse(atob(padded));
    if (Array.isArray(parsed) && (parsed.length === 2 || parsed.length === 3) && typeof parsed[0] === 'string' && Number.isInteger(parsed[1])) {
      return [parsed[0], parsed[1] as number, parsed[2] === 1 ? 1 : 0];
    }
  } catch {
    // Falls through to the single validation error below.
  }
  throw invalid('Con trỏ phân trang không hợp lệ.');
}

/** One page of the list, newest change first; `next_cursor` is null on the last page. */
export async function listRequestsPage(
  ctx: Ctx, filter: ListFilter, page: { limit?: number; cursor?: string },
): Promise<{ items: RequestSummary[]; next_cursor: string | null }> {
  return withSearchFallback((fts) => requestsPage(ctx, filter, page, fts));
}

async function requestsPage(
  ctx: Ctx, filter: ListFilter, page: { limit?: number; cursor?: string }, fts: boolean,
): Promise<{ items: RequestSummary[]; next_cursor: string | null }> {
  const limit = Math.min(Math.max(Math.trunc(page.limit ?? PAGE_DEFAULT) || PAGE_DEFAULT, 1), PAGE_MAX);
  const { where, binds, rank } = listWhere(ctx, filter, fts);
  const selectBinds: unknown[] = rank ? rank.binds : [];
  if (page.cursor) {
    const [updatedAt, id, hit] = decodeCursor(page.cursor);
    if (rank) {
      // Ranked (a search): title hits come first, then the same newest-first order inside each rank.
      where.push(`(${rank.sql} > ? OR (${rank.sql} = ? AND (r.updated_at < ? OR (r.updated_at = ? AND r.id < ?))))`);
      binds.push(...rank.binds, hit, ...rank.binds, hit, updatedAt, updatedAt, id);
    } else {
      where.push('(r.updated_at < ? OR (r.updated_at = ? AND r.id < ?))');
      binds.push(updatedAt, updatedAt, id);
    }
  }
  const head = rank ? SUMMARY_SQL.replace('SELECT r.*,', `SELECT r.*, ${rank.sql} AS rank_hit,`) : SUMMARY_SQL;
  const sql = `${head} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${rank ? `${rank.sql}, ` : ''}r.updated_at DESC, r.id DESC LIMIT ?`;
  const { results } = await ctx.env.DB.prepare(sql).bind(...selectBinds, ...binds, ...(rank?.binds ?? []), limit + 1).all<Row>();
  const more = results.length > limit;
  const kept = results.slice(0, limit);
  const items = kept.map(toSummary);
  const last = items[items.length - 1];
  const lastRow = kept[kept.length - 1];
  return { items, next_cursor: more && last ? encodeCursor(last.updated_at, last.id, rank ? Number(lastRow?.rank_hit ?? 0) : undefined) : null };
}

export async function loadRow(ctx: Ctx, id: number): Promise<Row> {
  const row = await ctx.env.DB.prepare(`${SUMMARY_SQL} WHERE r.id = ?`).bind(id).first<Row>();
  const org = scopedOrg(ctx);
  if (!row || (org !== null && row.project_org !== org)) throw notFound();
  return row;
}

/** The requester's side may edit the content only before work is decided; the owner may always correct it. */
function canEdit(ctx: Ctx, row: Row): boolean {
  if (ctx.actor.kind === 'owner') return true;
  if (ctx.actor.kind !== 'partner') return false;
  return EDITABLE_STATUSES.includes(row.status as Status);
}

function parseIds(value: string): number[] {
  try {
    const parsed: unknown = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.filter((item): item is number => typeof item === 'number') : [];
  } catch (error) {
    console.error(JSON.stringify({ event: 'triage_related_unreadable', error: String(error) }));
    return [];
  }
}

export function toTriage(row: Row): TriageDto {
  const text = (key: string): string => (row[key] as string) ?? '';
  return {
    summary: text('summary'), completeness: text('completeness') as TriageDto['completeness'],
    questions: parseOptions(text('questions')), suggested_type: text('suggested_type') as TriageDto['suggested_type'],
    suggested_priority: text('suggested_priority') as TriageDto['suggested_priority'],
    suggested_severity: (text('suggested_severity') || 'none') as TriageDto['suggested_severity'], tier: text('tier') as TriageDto['tier'],
    estimate_hours: (row.estimate_hours as number) ?? 0,
    related: parseIds(text('related')),
    risks: text('risks'), recommendation: text('recommendation') as TriageDto['recommendation'], reason: text('reason'),
    duplicate_of: (row.duplicate_of as number) ?? null, covers_more: row.covers_more === 1,
    compliance: (text('compliance') || 'ok') as TriageDto['compliance'], compliance_note: text('compliance_note'),
    quick_answers: parseOptions(text('quick_answers')), proposed_title: text('proposed_title'),
    proposed_description: text('proposed_description'), proposed_criteria: parseOptions(text('proposed_criteria')),
    handling: text('handling') === 'ops' ? 'ops' : 'code',
    ...(row.owner_only == null ? {} : { owner_only: row.owner_only === 1, owner_only_reason: text('owner_only_reason') }),
    ...(text('reject_ground') ? { reject_ground: text('reject_ground') as TriageDto['reject_ground'], alternative: text('alternative') } : {}),
    asked: row.asked === 1, created_at: text('created_at'),
  };
}

/** Readings of one version and attempts per reading, as the pre-review counts them (services/triage.ts). */
const INTAKE_READINGS = 3;
const INTAKE_ATTEMPTS = 3;
/** Past this, a request the AI has not read is with the owner anyway: intake never shows "reading" forever. */
const INTAKE_PATIENCE_MS = 60 * 60_000;

/** Whether the AI pre-review is still to read the current version of a submitted request (RT-0159). */
function intakeState(ctx: Ctx, row: Row, reading: Row): IntakeState {
  if (row.status !== 'submitted') return null;
  if (!hasApiKey(ctx.env)) return 'with_owner';
  const state = reading.state as string | null | undefined;
  if (state === 'ok' || state === 'refused') return 'with_owner';
  if (state === 'failed' && Number(reading.attempts ?? 0) >= INTAKE_ATTEMPTS) return 'with_owner';
  if (Number(reading.earlier ?? 0) >= INTAKE_READINGS) return 'with_owner';
  if (reading.capped === new Date().toISOString().slice(0, 7)) return 'with_owner';
  if (Date.now() - Date.parse(String(row.updated_at)) > INTAKE_PATIENCE_MS) return 'with_owner';
  return 'reading';
}

function toInvestigation(row: Row): InvestigationDto {
  return {
    id: row.id as number, stage: row.stage as InvestigationStage, findings: row.findings as string, impact: row.impact as string,
    workaround: row.workaround as string, customer_message: row.customer_message as string, eta: row.eta as string,
    author: row.author as string, created_at: row.created_at as string,
  };
}

export async function getRequest(ctx: Ctx, id: number): Promise<RequestDetail> {
  const row = await loadRow(ctx, id);
  const staff = isStaff(ctx);
  const db = ctx.env.DB;
  const [tasks, comments, events, attachments, logs, triage, investigations, reading] = await db.batch<Row>([
    db.prepare('SELECT * FROM tasks WHERE request_id = ? ORDER BY id').bind(id),
    db.prepare(`SELECT * FROM comments WHERE request_id = ? ${staff ? '' : 'AND internal = 0'} ORDER BY id`).bind(id),
    db.prepare(
      `SELECT * FROM events WHERE request_id = ? ${staff ? '' : `AND kind NOT IN (${INTERNAL_EVENT_KINDS.map(() => '?').join(', ')})`}
       ORDER BY id DESC LIMIT 200`,
    ).bind(id, ...(staff ? [] : INTERNAL_EVENT_KINDS)),
    db.prepare(
      `SELECT a.* FROM attachments a LEFT JOIN comments c ON c.id = a.comment_id
       WHERE a.request_id = ? AND a.draft = 0 ${staff ? '' : 'AND COALESCE(c.internal, 0) = 0'} ORDER BY a.created_at`,
    ).bind(id),
    db.prepare('SELECT * FROM work_logs WHERE request_id = ? ORDER BY id').bind(id),
    db.prepare("SELECT * FROM triage WHERE request_id = ? AND state = 'ok' ORDER BY id DESC LIMIT 1").bind(id),
    db.prepare('SELECT * FROM investigations WHERE request_id = ? ORDER BY id DESC LIMIT 50').bind(id),
    db.prepare(
      `SELECT (SELECT state FROM triage WHERE request_id = ?1 AND request_updated_at = ?2) AS state,
              (SELECT attempts FROM triage WHERE request_id = ?1 AND request_updated_at = ?2) AS attempts,
              (SELECT COUNT(*) FROM triage WHERE request_id = ?1 AND request_updated_at <> ?2) AS earlier,
              (SELECT value FROM settings WHERE key = 'triage_cap_month') AS capped`,
    ).bind(id, row.updated_at),
  ]);
  const text = (key: string): string => (row[key] as string) ?? '';
  const acceptReview = row.delivered_at ? await loadAcceptReview(ctx, id) : null;
  const autoEvidence = row.delivered_at ? await readAutoEvidence(ctx.env, id, row.delivered_at as string) : null;
  return {
    ...toSummary(row),
    description: text('description'), business_reason: text('business_reason'),
    current_behavior: text('current_behavior'), expected_behavior: text('expected_behavior'),
    steps_to_reproduce: text('steps_to_reproduce'), acceptance_criteria: text('acceptance_criteria'),
    location: text('location'), environment: text('environment'), affected_scope: text('affected_scope'),
    resume_status: (row.resume_status as Status) ?? null,
    handoff_note: staff ? text('handoff_note') : '', handoff_at: staff ? text('handoff_at') : '',
    cloud_prep: staff ? await cloudPrepText(ctx.env, row) : '',
    estimate_hours: (row.estimate_hours as number) ?? null, estimate_cost_vnd: (row.estimate_cost_vnd as number) ?? null,
    solution: text('solution'), result: text('result'),
    verification: text('verification'), partner_check: text('partner_check'),
    evidence_items: readEvidence(row.evidence_items), accept_review: acceptReview, auto_evidence: autoEvidence,
    decided_by: (row.decided_by as string) ?? null, decided_at: (row.decided_at as string) ?? null,
    decision_note: text('decision_note'),
    started_at: (row.started_at as string) ?? null, delivered_at: (row.delivered_at as string) ?? null,
    closed_at: (row.closed_at as string) ?? null,
    merged_into: (row.merged_into as number) ?? null,
    investigations: investigations!.results.map(toInvestigation),
    tasks: tasks!.results as unknown as TaskDto[],
    comments: comments!.results.map((c) => ({ ...c, internal: c.internal === 1 })) as unknown as CommentDto[],
    events: events!.results as unknown as EventDto[],
    attachments: attachments!.results.map(({ r2_key: _key, draft: _draft, ...rest }) => rest) as unknown as AttachmentDto[],
    work_logs: logs!.results as unknown as WorkLogDto[],
    actions: availableActions(row.status as Status, ctx.actor.kind),
    can_edit: canEdit(ctx, row),
    triage: staff && triage!.results[0] ? toTriage(triage!.results[0]) : null,
    intake: intakeState(ctx, row, reading!.results[0] ?? {}),
  };
}

async function requireProject(ctx: Ctx, projectId: string): Promise<void> {
  const project = await ctx.env.DB.prepare('SELECT id, org FROM projects WHERE id = ? AND active = 1').bind(projectId).first<{ org: string }>();
  const org = scopedOrg(ctx);
  if (!project || (org !== null && project.org !== org)) throw invalid('Dự án không hợp lệ', { project_id: 'Dự án không tồn tại hoặc đã ngừng.' });
}

function parseInput(raw: unknown): RequestInput {
  const { value, errors } = validateRequestInput(raw);
  if (!value) throw invalid('Yêu cầu chưa đủ thông tin', errors);
  return value;
}

const CONTENT_COLUMNS = [
  'project_id', 'type', 'title', 'priority', 'severity', 'description', 'business_reason', 'current_behavior',
  'expected_behavior', 'steps_to_reproduce', 'acceptance_criteria', 'location', 'environment', 'affected_scope',
  'desired_date',
] as const;

/** Who approves a permission request the AI filed for the iMac (RT-0427), and the note it carries. */
const IMAC_DECIDER = 'AI (toàn quyền)';
const ROADMAP_DECIDER = 'Hub (lộ trình sống)';
const ROADMAP_NOTE = 'Việc lộ trình hub tự đề ra và tự duyệt trong trần ngân sách AI (RT-0556).';
/** ADR 0122 (RT-1041): a capability upgrade the hub AI files for itself, the cloud or a project is approved at once. */
const UPGRADE_DECIDER = 'AI hub (nâng cấp năng lực)';
const UPGRADE_NOTE = 'Nâng cấp năng lực khẩn cấp do AI hub tự lập và tự duyệt trong quyền tự quyết (ADR 0122, RT-1041).';
/** RT-1304 (ADR 0149): a cause the session-log sweep saw repeat is filed and approved by the hub itself. */
const SESSION_LOG_DECIDER = 'Hub (nhật ký phiên)';
const SESSION_LOG_NOTE = 'Lỗi lặp lại trong nhật ký phiên cloud, hub tự lập và tự duyệt để sửa tận gốc (RT-1304, ADR 0149).';
const IMAC_GRANT_NOTE = 'Yêu cầu cấp quyền cho AI: iMac hoặc phiên cloud toàn quyền duyệt và làm trọn (RT-0416, RT-0427, RT-0451).';

export interface CreateOptions {
  /**
   * The owner asked the agent for this work directly in a session. The request is recorded as already
   * approved by the owner, so the partner sees it and its cost like any other.
   */
  ownerDirect?: boolean;
  /**
   * 'ai_self': an upgrade the hub's AI proposes for itself or a project (ADR 0029). It always waits for the owner
   * (status submitted) and auto-approval must skip it. 'ai_grant': a request for access the AI needs (ADR 0036), also
   * submitted, which auto-approval approves unless destructive. `originKey` is the normalised title it is deduped on.
   * 'ai_upgrade' (ADR 0122): a capability upgrade the hub AI files to unblock work; with approveNow it is approved at once.
   */
  origin?: 'ai_self' | 'ai_grant' | 'ai_roadmap' | 'ai_upgrade' | 'session-log';
  originKey?: string;
  /**
   * Only the iMac may work this request (RT-0427). With `origin: 'ai_grant'` the request is a permission the AI
   * lacks: it is approved at once (the iMac has full authority, RT-0416) and handed to the iMac, never the cloud.
   */
  requiresImac?: boolean;
  /**
   * RT-0451: an 'ai_grant' the AI files for a permission it lacks is approved at once whoever works it (the iMac or a cloud
   * session, both with full authority), not only when it is iMac-only.
   */
  approveNow?: boolean;
  /**
   * RT-0581: only the owner may approve it. The AI pre-review still reads it but never approves, fast-tracks, merges,
   * rejects or asks on it (`requests.owner_hold`).
   */
  ownerHold?: boolean;
  /** Draft attachments uploaded before the request existed are not supported; files are added after creation. */
}

export async function createRequest(ctx: Ctx, raw: unknown, options: CreateOptions = {}): Promise<RequestDetail> {
  if (ctx.actor.kind === 'viewer') throw forbidden();
  const proposal = options.origin !== undefined && ctx.actor.kind === 'agent';
  if (ctx.actor.kind === 'agent' && !options.ownerDirect && !proposal) {
    throw forbidden('AI chỉ tạo yêu cầu khi chủ dự án yêu cầu trực tiếp (owner_direct).');
  }
  const input = parseInput(raw);
  const tenant = tenantOf(raw);
  await requireProject(ctx, input.project_id);
  const now = nowIso();
  const direct = options.ownerDirect === true && ctx.actor.kind === 'agent' && !proposal;
  const imacGrant = proposal && options.origin === 'ai_grant' && (options.requiresImac === true || options.approveNow === true);
  // RT-0556: a roadmap item the weekly run approved itself (capped per week, never spending/legal/customer data).
  const roadmapGo = proposal && options.origin === 'ai_roadmap' && options.approveNow === true;
  // RT-0749: a request the project owner files themselves needs no approval step (partners keep it).
  const ownerFiled = ctx.actor.kind === 'owner' && !proposal && !direct;
  const upgradeGo = proposal && options.origin === 'ai_upgrade' && options.approveNow === true;
  const sessionLogGo = proposal && options.origin === 'session-log' && options.approveNow === true;
  const approved = direct || imacGrant || roadmapGo || upgradeGo || sessionLogGo || ownerFiled;
  const requesterName = direct ? 'Chủ dự án (ghi nhận qua AI)' : ctx.actor.name;
  const result = await ctx.env.DB.prepare(
    `INSERT INTO requests (${CONTENT_COLUMNS.join(', ')}, status, requester_email, requester_name,
       decided_by, decided_at, decision_note, origin, origin_key, owner_hold, created_at, updated_at)
     VALUES (${CONTENT_COLUMNS.map(() => '?').join(', ')}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    ...CONTENT_COLUMNS.map((column) => input[column]),
    approved ? 'approved' : 'submitted', direct ? 'owner-direct' : ctx.actor.id, requesterName,
    direct ? 'Chủ dự án' : ownerFiled ? ctx.actor.name : imacGrant ? IMAC_DECIDER : roadmapGo ? ROADMAP_DECIDER : upgradeGo ? UPGRADE_DECIDER : sessionLogGo ? SESSION_LOG_DECIDER : null, approved ? now : null,
    direct ? 'Chủ dự án yêu cầu trực tiếp trong phiên làm việc.' : ownerFiled ? 'Chủ dự án tạo yêu cầu nên được duyệt sẵn.' : imacGrant ? IMAC_GRANT_NOTE : roadmapGo ? ROADMAP_NOTE : upgradeGo ? UPGRADE_NOTE : sessionLogGo ? SESSION_LOG_NOTE : '',
    proposal ? options.origin : '', proposal ? (options.originKey ?? '').slice(0, 300) : '',
    // RT-0581: the hold is written with the row, so no AI pre-review can see the grant without it.
    options.ownerHold === true ? 1 : 0, now, now,
  ).run();
  const id = result.meta.last_row_id as number;
  if (options.requiresImac === true) {
    await ctx.env.DB.prepare('UPDATE requests SET requires_imac = 1 WHERE id = ?').bind(id).run();
  }
  if (tenant.tenant_id) {
    await ctx.env.DB.prepare('UPDATE requests SET tenant_id = ?, tenant_name = ? WHERE id = ?').bind(tenant.tenant_id, tenant.tenant_name, id).run();
  }
  await eventStmt(ctx, id, direct || ownerFiled ? 'created_owner_direct' : proposal ? 'created_ai_self' : 'created', input.title, now).run();
  if (ownerFiled) ctx.defer(publishEvent(ctx.env, 'approved', id, now)); // dispatch at once (RT-0522)
  const detail = await getRequest(ctx, id);
  notify(ctx, id, ownerFiled ? 'Chủ dự án tạo yêu cầu (đã duyệt sẵn)' : direct ? 'Yêu cầu trực tiếp từ chủ dự án (đã duyệt)' : imacGrant ? 'AI thiếu quyền: iMac tự duyệt và xử lý' : roadmapGo ? 'Hub tự đề ra việc lộ trình (đã duyệt)' : upgradeGo ? 'AI hub tự lập nâng cấp năng lực khẩn cấp (đã duyệt)' : proposal ? (options.origin === 'ai_grant' ? 'AI xin cấp quyền để làm việc (tự duyệt nếu không phá huỷ)' : 'AI đề xuất nâng cấp, chờ bạn duyệt') : 'Yêu cầu mới chờ duyệt', undefined, {
    receipt: true,
    // The partner's request waits for the owner; work the owner logged or the AI proposed shows as a card, no message.
    level: direct || ownerFiled ? 'routine' : proposal ? 'milestone' : undefined,
  });
  return detail;
}

export async function updateContent(ctx: Ctx, id: number, raw: unknown): Promise<RequestDetail> {
  const row = await loadRow(ctx, id);
  if (!canEdit(ctx, row)) {
    throw new AppError(409, 'NOT_EDITABLE', 'Yêu cầu đã được duyệt nên không sửa nội dung được. Hãy bình luận hoặc tạo yêu cầu mới.');
  }
  const input = parseInput(raw);
  await requireProject(ctx, input.project_id);
  const now = nowIso();
  const changed: string[] = CONTENT_COLUMNS.filter((column) => (row[column] ?? null) !== (input[column] ?? null));
  // The customer is changed only by a form that sends it (RT-0272); a project change without one clears it.
  const sendsTenant = !!raw && typeof raw === 'object' && 'tenant_id' in raw;
  const tenant = sendsTenant ? tenantOf(raw)
    : input.project_id !== row.project_id ? { tenant_id: '', tenant_name: '' }
      : { tenant_id: (row.tenant_id as string) ?? '', tenant_name: (row.tenant_name as string) ?? '' };
  if (tenant.tenant_id !== ((row.tenant_id as string) ?? '')) changed.push('tenant_id');
  if (changed.length === 0) return getRequest(ctx, id);
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `UPDATE requests SET ${CONTENT_COLUMNS.map((column) => `${column} = ?`).join(', ')}, tenant_id = ?, tenant_name = ?, updated_at = ? WHERE id = ?`,
    ).bind(...CONTENT_COLUMNS.map((column) => input[column]), tenant.tenant_id, tenant.tenant_name, now, id),
    eventStmt(ctx, id, 'content_edited', changed.join(', '), now),
  ]);
  notify(ctx, id, `${ctx.actor.name} đã sửa nội dung yêu cầu`, `Trường thay đổi: ${changed.join(', ')}`, {
    level: ctx.actor.kind === 'partner' ? 'action' : 'routine',
  });
  return getRequest(ctx, id);
}

/** Changes only the priority (RT-0366 L2), with the same permission as editing the content; logged as a content edit. */
export async function updatePriority(ctx: Ctx, id: number, raw: unknown): Promise<RequestDetail> {
  const row = await loadRow(ctx, id);
  if (!canEdit(ctx, row)) {
    throw new AppError(409, 'NOT_EDITABLE', 'Yêu cầu đã được duyệt nên không đổi mức ưu tiên được. Hãy bình luận hoặc tạo yêu cầu mới.');
  }
  const priority = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).priority : undefined;
  if (typeof priority !== 'string' || !(PRIORITIES as readonly string[]).includes(priority)) {
    throw invalid('Chọn mức ưu tiên.', { priority: 'Chọn mức ưu tiên.' });
  }
  if (row.priority === priority) return getRequest(ctx, id);
  const now = nowIso();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare('UPDATE requests SET priority = ?, updated_at = ? WHERE id = ?').bind(priority, now, id),
    eventStmt(ctx, id, 'content_edited', 'priority', now),
  ]);
  notify(ctx, id, `${ctx.actor.name} đã đổi mức ưu tiên`, `Mức ưu tiên: ${PRIORITY_LABELS[priority as keyof typeof PRIORITY_LABELS]}`, {
    level: ctx.actor.kind === 'partner' ? 'action' : 'routine',
  });
  return getRequest(ctx, id);
}

/** RT-1072: refuses a "bắt buộc iMac" mark when the request names no physical work. */
export function assertPhysicalImac(row: Record<string, unknown>): void {
  const fields = ['title', 'description', 'expected_behavior', 'acceptance_criteria', 'location', 'affected_scope'];
  if (!needsPhysicalMachine(...fields.map((f) => (typeof row[f] === 'string' ? (row[f] as string) : '')))) {
    throw invalid('Chỉ việc cần máy thật (macOS/Xcode/simulator iOS, thiết bị hoặc mạng LAN tại khách sạn, đăng nhập bằng thiết bị của owner) mới bắt buộc iMac. Thiếu khoá/quyền/công cụ: dùng request_capability, request_imac_access hoặc request_upgrade.');
  }
}

/**
 * Mark a request as one only the iMac works (RT-0427): the hub's ops agent and the cloud skip it, the iMac watcher
 * takes it first. The owner sets it from the request page; an AI session may set it on work it holds.
 */
export async function setRequiresImac(ctx: Ctx, id: number, raw: unknown): Promise<RequestDetail> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const row = await loadRow(ctx, id);
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).requires_imac : undefined;
  if (typeof value !== 'boolean') throw invalid('Chọn có hay không.', { requires_imac: 'Chọn có hay không.' });
  if ((Number(row.requires_imac ?? 0) === 1) === value) return getRequest(ctx, id);
  // RT-1072: an AI session marks "bắt buộc iMac" only for work that needs a real machine; the rest it does or has the hub supply.
  if (value && ctx.actor.kind === 'agent') assertPhysicalImac(row);
  const now = nowIso();
  await ctx.env.DB.batch([
    // Taking it off the cloud also drops any cloud claim so the iMac watcher can pick it up at once.
    ctx.env.DB.prepare(
      // RT-1056: a hand-set mark is the owner's (never released by the hub); a mark taken off by hand is never put back.
      `UPDATE requests SET requires_imac = ?, imac_pref = ${value ? 0 : 2}, updated_at = ?,
         claimed_by = CASE WHEN ? = 1 AND claimed_by = 'cloud' THEN '' ELSE claimed_by END,
         claim_account = CASE WHEN ? = 1 AND claimed_by = 'cloud' THEN '' ELSE claim_account END,
         claim_until = CASE WHEN ? = 1 AND claimed_by = 'cloud' THEN '' ELSE claim_until END
       WHERE id = ?`,
    ).bind(value ? 1 : 0, now, value ? 1 : 0, value ? 1 : 0, value ? 1 : 0, id),
    eventStmt(ctx, id, 'content_edited', value ? 'requires_imac:on' : 'requires_imac:off', now),
  ]);
  notify(ctx, id, value ? 'Yêu cầu chuyển sang bắt buộc iMac xử lý' : 'Yêu cầu bỏ bắt buộc iMac xử lý', undefined, { level: 'routine' });
  return getRequest(ctx, id);
}

export interface DeliveryPatch {
  estimate_hours?: number | null;
  estimate_cost_vnd?: number | null;
  planned_date?: string | null;
  solution?: string;
  result?: string;
}

/** Estimate, plan, solution and result: written by the owner or the agent at any point of the work. */
export async function updateDelivery(ctx: Ctx, id: number, patch: DeliveryPatch): Promise<RequestDetail> {
  if (!isStaff(ctx)) throw forbidden();
  assertReleasedToAgent(ctx, await loadRow(ctx, id));
  const sets: string[] = [];
  const binds: unknown[] = [];
  const number = (key: 'estimate_hours' | 'estimate_cost_vnd'): void => {
    const value = patch[key];
    if (value === undefined) return;
    if (value !== null && (!Number.isFinite(value) || value < 0)) throw invalid(`${key} phải là số không âm.`);
    sets.push(`${key} = ?`);
    binds.push(value === null ? null : key === 'estimate_cost_vnd' ? Math.round(value) : value);
  };
  number('estimate_hours');
  number('estimate_cost_vnd');
  if (patch.planned_date !== undefined) {
    if (patch.planned_date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(patch.planned_date)) {
      throw invalid('planned_date phải có dạng YYYY-MM-DD.');
    }
    // A date set by hand is kept; clearing it hands the request back to the scheduler.
    sets.push('planned_date = ?', 'planned_by = ?');
    binds.push(patch.planned_date, patch.planned_date === null ? '' : 'manual');
  }
  for (const key of ['solution', 'result'] as const) {
    const value = patch[key];
    if (value === undefined) continue;
    if (value.length > 10000) throw invalid(`${key} tối đa 10000 ký tự.`);
    sets.push(`${key} = ?`);
    binds.push(value.trim());
  }
  if (sets.length === 0) return getRequest(ctx, id);
  const before = patch.planned_date ? await loadRow(ctx, id) : null;
  const now = nowIso();
  const fields = sets.map((set) => set.split(' ')[0]).join(', ');
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(`UPDATE requests SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).bind(...binds, now, id),
    eventStmt(ctx, id, 'delivery_updated', fields, now),
  ]);
  notify(ctx, id, `${ctx.actor.name} cập nhật ước tính / giải pháp`, `Trường: ${fields}`, { progress: true });
  // A planned date set later than what the requester was told is e-mailed to them (RT-0234).
  if (before && patch.planned_date) {
    const told = (before.told_planned_date as string | null) ?? (before.planned_date as string | null) ?? null;
    await tellSlips(ctx, [{ id, status: before.status as string, told, next: patch.planned_date }], 1, 'nhóm làm cập nhật lại kế hoạch theo khối lượng thực tế.');
  }
  return getRequest(ctx, id);
}
