import { forbidden, invalid, type Env } from '../env';
import { isStaff, stamp, type Ctx } from './context';
import { redact } from './githubKnowledge';

/**
 * Project map (RT-1166). A structured, versioned map of one active project that project sessions write from the code and the
 * handover. The hub does not trust it blindly: freshness is measured against the repository snapshot and the clock, and
 * coverage is graded on a standard question set whose answers must appear in the map AND in the repository snapshot.
 */

export const MAP_MAX_CHARS = 24_000;
/** A map older than this is stale (the weekly self-assessment files a refresh). */
export const MAP_MAX_AGE_DAYS = 7;
/** A moved repository HEAD makes a map stale after this many days (a grace for work in progress). */
export const MAP_HEAD_GRACE_DAYS = 2;
export const MIN_QUESTIONS = 10;
const DAY = 24 * 3600_000;

export interface MapLink { project: string; direction: 'in' | 'out' | 'both'; via: string; data: string; sensitive?: boolean }
export interface MapQuestion { q: string; expect: string[] }
export interface ProjectMapBody {
  summary?: string;
  modules: { name: string; path: string; purpose: string }[];
  tables: { name: string; db: string; purpose: string }[];
  apis: { route: string; purpose: string }[];
  mcp: { name: string; purpose: string }[];
  hosts: { name: string; kind: string; detail: string }[];
  /** Key NAMES only (never values). */
  keys: string[];
  links: MapLink[];
  sensitive: { what: string; why: string }[];
  questions: MapQuestion[];
}
export interface StoredMap { project_id: string; version: number; built_at: string; built_by: string; commit_sha: string; coverage: number; map: ProjectMapBody }

const SECTIONS = ['modules', 'tables', 'apis', 'mcp', 'hosts', 'keys', 'links', 'sensitive'] as const;
/** Sections that count toward structural coverage (keys and mcp may be legitimately empty). */
const REQUIRED = ['modules', 'tables', 'apis', 'hosts', 'links', 'sensitive'] as const;

const str = (value: unknown, max: number): string => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value.slice(0, 200) : []);
const rec = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? value as Record<string, unknown> : {});

/** Normalises what a session sent; throws a validation error for a map that carries a secret or is too large. */
export function parseMap(raw: unknown): ProjectMapBody {
  const input = typeof raw === 'string' ? safeJson(raw) : rec(raw);
  const body: ProjectMapBody = {
    summary: str(input.summary, 600),
    modules: list(input.modules).map((x) => ({ name: str(rec(x).name, 80), path: str(rec(x).path, 160), purpose: str(rec(x).purpose, 240) })).filter((x) => x.name),
    tables: list(input.tables).map((x) => ({ name: str(rec(x).name, 80), db: str(rec(x).db, 60), purpose: str(rec(x).purpose, 200) })).filter((x) => x.name),
    apis: list(input.apis).map((x) => ({ route: str(rec(x).route, 120), purpose: str(rec(x).purpose, 200) })).filter((x) => x.route),
    mcp: list(input.mcp).map((x) => ({ name: str(rec(x).name, 80), purpose: str(rec(x).purpose, 200) })).filter((x) => x.name),
    hosts: list(input.hosts).map((x) => ({ name: str(rec(x).name, 80), kind: str(rec(x).kind, 40), detail: str(rec(x).detail, 200) })).filter((x) => x.name),
    keys: list(input.keys).map((x) => str(x, 80)).filter(Boolean),
    links: list(input.links).map((x) => {
      const o = rec(x);
      const dir = o.direction === 'in' || o.direction === 'out' ? o.direction : 'both';
      return { project: str(o.project, 60), direction: dir, via: str(o.via, 200), data: str(o.data, 200), sensitive: o.sensitive === true } as MapLink;
    }).filter((x) => x.project),
    sensitive: list(input.sensitive).map((x) => ({ what: str(rec(x).what, 160), why: str(rec(x).why, 200) })).filter((x) => x.what),
    questions: list(input.questions).map((x) => ({
      q: str(rec(x).q, 200), expect: list(rec(x).expect).map((e) => str(e, 80)).filter(Boolean).slice(0, 6),
    })).filter((x) => x.q && x.expect.length),
  };
  const text = JSON.stringify(body);
  if (text.length > MAP_MAX_CHARS) throw invalid(`Bản đồ tối đa ${MAP_MAX_CHARS} ký tự.`);
  if (redact(text) !== text) throw invalid('Bản đồ chứa chuỗi giống khoá/mật khẩu hoặc đường dẫn cá nhân: chỉ ghi tên khoá, không ghi giá trị.');
  return body;
}

function safeJson(text: string): Record<string, unknown> {
  try {
    return rec(JSON.parse(text));
  } catch (error) {
    throw invalid(`Bản đồ không phải JSON hợp lệ: ${String(error)}`);
  }
}

const norm = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ');

/** Text of the map without its questions: what an answer must be found in. */
function mapText(map: ProjectMapBody): string {
  return norm(JSON.stringify({ ...map, questions: undefined }));
}

export interface Coverage { percent: number; sections: number; questions: number; verified: number; unverifiable: string[] }

/**
 * Pure grading. `truth` is the repository snapshot (and CLAUDE.md/README inside it). A question counts as verified only when
 * every expected term is in the map and in the truth, so a map cannot score by quoting itself. Without a snapshot no
 * question can be verified. 50% structure (required sections filled), 50% verified questions out of at least MIN_QUESTIONS.
 */
export function gradeMap(map: ProjectMapBody, truth: string): Coverage {
  const sections = REQUIRED.filter((key) => map[key].length > 0).length;
  const body = mapText(map);
  const facts = norm(truth);
  const unverifiable: string[] = [];
  let verified = 0;
  for (const item of map.questions) {
    const ok = facts !== '' && item.expect.every((term) => body.includes(norm(term)) && facts.includes(norm(term)));
    if (ok) verified += 1;
    else unverifiable.push(item.q);
  }
  const denominator = Math.max(MIN_QUESTIONS, map.questions.length);
  const percent = Math.round(50 * (sections / REQUIRED.length) + 50 * (verified / denominator));
  return { percent, sections, questions: map.questions.length, verified, unverifiable: unverifiable.slice(0, 20) };
}

export interface Freshness { state: 'missing' | 'fresh' | 'stale'; age_days: number | null; reason: string }

/** Pure: compares the map with the clock and the repository HEAD the hub last snapshotted. */
export function freshness(map: { built_at: string; commit_sha: string } | null, headSha: string, now: number): Freshness {
  if (!map) return { state: 'missing', age_days: null, reason: 'Chưa có bản đồ dự án.' };
  const age = (now - (Date.parse(map.built_at) || 0)) / DAY;
  const ageDays = Math.round(age * 10) / 10;
  if (age > MAP_MAX_AGE_DAYS) return { state: 'stale', age_days: ageDays, reason: `Bản đồ cũ ${Math.floor(age)} ngày (quá ${MAP_MAX_AGE_DAYS}).` };
  if (headSha && map.commit_sha && !headSha.startsWith(map.commit_sha.slice(0, 12)) && age > MAP_HEAD_GRACE_DAYS) {
    return { state: 'stale', age_days: ageDays, reason: `Mã nguồn đã đổi (HEAD ${headSha.slice(0, 7)}) sau bản đồ ${Math.floor(age)} ngày trước.` };
  }
  return { state: 'fresh', age_days: ageDays, reason: '' };
}

interface Row { project_id: string; version: number; map: string; commit_sha: string; coverage: number; built_by: string; built_at: string }

const toStored = (row: Row): StoredMap => ({ ...row, map: JSON.parse(row.map) as ProjectMapBody });

export async function latestMap(env: Env, projectId: string): Promise<StoredMap | null> {
  const row = await env.DB.prepare('SELECT * FROM project_maps WHERE project_id = ? ORDER BY version DESC LIMIT 1').bind(projectId).first<Row>();
  return row ? toStored(row) : null;
}

async function snapshotOf(env: Env, projectId: string): Promise<{ snapshot: string; commit_sha: string }> {
  const row = await env.DB.prepare("SELECT COALESCE(snapshot, '') AS snapshot, COALESCE(commit_sha, '') AS commit_sha FROM project_knowledge WHERE project_id = ?")
    .bind(projectId).first<{ snapshot: string; commit_sha: string }>();
  return row ?? { snapshot: '', commit_sha: '' };
}

/** Saves a new version, graded against the current snapshot. Staff only; the version number is assigned here. */
export async function saveProjectMap(ctx: Ctx, input: { project_id?: string; map?: unknown }): Promise<StoredMap & { coverage_detail: Coverage }> {
  if (!isStaff(ctx)) throw forbidden();
  const projectId = (input.project_id ?? '').trim();
  const project = await ctx.env.DB.prepare('SELECT 1 AS x FROM projects WHERE id = ?').bind(projectId).first();
  if (!project) throw invalid('Không có dự án này.', { project_id: 'Mã dự án không tồn tại.' });
  const body = parseMap(input.map);
  if (!SECTIONS.some((key) => body[key].length > 0)) throw invalid('Bản đồ trống: cần ít nhất một mục (modules, tables, apis, ...).');
  const snap = await snapshotOf(ctx.env, projectId);
  const detail = gradeMap(body, snap.snapshot);
  const previous = await ctx.env.DB.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM project_maps WHERE project_id = ?').bind(projectId).first<number>('v');
  const version = (previous ?? 0) + 1;
  const at = stamp();
  await ctx.env.DB.prepare('INSERT INTO project_maps (project_id, version, map, commit_sha, coverage, built_by, built_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(projectId, version, JSON.stringify(body), snap.commit_sha.slice(0, 64), detail.percent, ctx.actor.name, at).run();
  console.info(JSON.stringify({ event: 'project_map_saved', project: projectId, version, coverage: detail.percent, by: ctx.actor.name }));
  const stored = await latestMap(ctx.env, projectId);
  if (!stored) throw new Error('project map vanished after insert');
  return { ...stored, coverage_detail: detail };
}

/** Team only: the latest map with its freshness and a fresh grading, or one status line per active project. */
export async function getProjectMap(ctx: Ctx, projectId: string, now = Date.now()): Promise<unknown> {
  if (!isStaff(ctx)) throw forbidden();
  return readProjectMap(ctx.env, projectId, now);
}

/** RT-1669: the read itself, without a session context, for the read-only inspect console (no write path). */
export async function readProjectMap(env: Ctx['env'], projectId: string, now = Date.now()): Promise<unknown> {
  if (projectId) {
    const map = await latestMap(env, projectId);
    const snap = await snapshotOf(env, projectId);
    return {
      project_id: projectId, map, freshness: freshness(map, snap.commit_sha, now),
      coverage: map ? gradeMap(map.map, snap.snapshot) : null,
    };
  }
  const { results } = await env.DB.prepare('SELECT id FROM projects WHERE active = 1 ORDER BY sort, id').all<{ id: string }>();
  const lines = [];
  for (const { id } of results) {
    const map = await latestMap(env, id);
    const snap = await snapshotOf(env, id);
    lines.push({ project_id: id, version: map?.version ?? 0, coverage: map?.coverage ?? 0, built_at: map?.built_at ?? null, freshness: freshness(map, snap.commit_sha, now).state });
  }
  return lines;
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** Compact text of a map for a brief: the facts a session needs first. */
export function mapDigest(projectId: string, map: ProjectMapBody, max: number): string {
  const lines = [
    `[${projectId}]${map.summary ? ` ${map.summary}` : ''}`,
    map.modules.length ? `Modules: ${map.modules.slice(0, 14).map((m) => `${m.name} (${m.path})`).join('; ')}` : '',
    map.tables.length ? `Tables: ${map.tables.slice(0, 20).map((t) => `${t.name}@${t.db}`).join(', ')}` : '',
    map.hosts.length ? `Hosts: ${map.hosts.map((h) => `${h.name} (${h.kind})`).join(', ')}` : '',
    map.links.length ? `Links: ${map.links.map((l) => `${l.direction === 'in' ? '←' : l.direction === 'out' ? '→' : '↔'} ${l.project} via ${l.via}${l.sensitive ? ' [sensitive]' : ''}`).join('; ')}` : '',
    map.sensitive.length ? `Money/data-critical: ${map.sensitive.map((s) => s.what).join('; ')}` : '',
  ].filter(Boolean);
  return clip(lines.join('\n'), max);
}

const MAP_BRIEF_MAX = 2200;

/**
 * The part of the map a request needs: its own project in full digest, and each project linked in either direction by a
 * few lines (what it is and how it connects back). '' when the project has no map yet.
 */
export async function mapExcerpt(env: Env, projectId: string): Promise<string> {
  const own = await latestMap(env, projectId);
  if (!own) return '';
  const parts = [mapDigest(projectId, own.map, 1400)];
  const linked = [...new Set(own.map.links.map((l) => l.project))].filter((id) => id !== projectId).slice(0, 4);
  for (const id of linked) {
    const other = await latestMap(env, id);
    if (!other) continue;
    const back = other.map.links.filter((l) => l.project === projectId).map((l) => `${l.direction} via ${l.via}`).join('; ');
    parts.push(clip(`[${id}] ${other.map.summary ?? ''}${back ? ` | back-link: ${back}` : ''}`, 300));
  }
  return clip(`Project map v${own.version} (${own.built_at.slice(0, 10)}):\n${parts.join('\n')}`, MAP_BRIEF_MAX);
}
