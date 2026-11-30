import { forbidden, invalid, type Env } from '../env';
import { isStaff, stamp, type Ctx } from './context';

/** Curated text is kept short enough to sit in every pre-review prompt; the snapshot is clipped by the watcher too. */
const SUMMARY_MAX = 8_000;
const SNAPSHOT_MAX = 30_000;

export interface ProjectKnowledge {
  project_id: string;
  summary: string; summary_updated_at: string | null; summary_updated_by: string;
  snapshot: string; commit_sha: string; snapshot_updated_at: string | null;
}

export interface KnowledgeInput { project_id?: string; summary?: string; snapshot?: string; commit_sha?: string }

const EMPTY = (projectId: string): ProjectKnowledge => ({
  project_id: projectId, summary: '', summary_updated_at: null, summary_updated_by: '',
  snapshot: '', commit_sha: '', snapshot_updated_at: null,
});

export async function readKnowledge(env: Env, projectId: string): Promise<ProjectKnowledge> {
  const row = await env.DB.prepare('SELECT * FROM project_knowledge WHERE project_id = ?').bind(projectId).first<ProjectKnowledge>();
  return row ?? EMPTY(projectId);
}

/** Team only: what the AI knows about one project, or a one-line status per project when no id is given. */
export async function getKnowledge(ctx: Ctx, projectId: string): Promise<ProjectKnowledge | Record<string, unknown>[]> {
  if (!isStaff(ctx)) throw forbidden();
  if (projectId) return readKnowledge(ctx.env, projectId);
  const { results } = await ctx.env.DB.prepare(
    `SELECT p.id AS project_id, p.name, LENGTH(COALESCE(k.summary, '')) AS summary_chars, k.summary_updated_at,
       LENGTH(COALESCE(k.snapshot, '')) AS snapshot_chars, COALESCE(k.commit_sha, '') AS commit_sha, k.snapshot_updated_at
     FROM projects p LEFT JOIN project_knowledge k ON k.project_id = p.id WHERE p.active = 1 ORDER BY p.sort, p.name`,
  ).all<Record<string, unknown>>();
  return results;
}

/**
 * Stores what a project session wrote about its project (`summary`) and/or the watcher's repository snapshot
 * (`snapshot` + `commit_sha`). A part that is not passed keeps its value.
 */
export async function saveKnowledge(ctx: Ctx, input: KnowledgeInput): Promise<ProjectKnowledge> {
  if (!isStaff(ctx)) throw forbidden();
  const projectId = (input.project_id ?? '').trim();
  const exists = await ctx.env.DB.prepare('SELECT 1 AS x FROM projects WHERE id = ?').bind(projectId).first();
  if (!exists) throw invalid('Không có dự án này.', { project_id: 'Mã dự án không tồn tại.' });
  const hasSummary = typeof input.summary === 'string';
  const hasSnapshot = typeof input.snapshot === 'string';
  if (!hasSummary && !hasSnapshot) throw invalid('Cần summary hoặc snapshot.');
  if (hasSummary && input.summary!.length > SUMMARY_MAX) throw invalid(`summary tối đa ${SUMMARY_MAX} ký tự.`);
  if (hasSnapshot && input.snapshot!.length > SNAPSHOT_MAX) throw invalid(`snapshot tối đa ${SNAPSHOT_MAX} ký tự.`);
  const at = stamp();
  const db = ctx.env.DB;
  const statements = [db.prepare('INSERT INTO project_knowledge (project_id) VALUES (?) ON CONFLICT (project_id) DO NOTHING').bind(projectId)];
  if (hasSummary) {
    statements.push(db.prepare('UPDATE project_knowledge SET summary = ?, summary_updated_at = ?, summary_updated_by = ? WHERE project_id = ?')
      .bind(input.summary!.trim(), at, ctx.actor.name, projectId));
  }
  if (hasSnapshot) {
    statements.push(db.prepare('UPDATE project_knowledge SET snapshot = ?, commit_sha = ?, snapshot_updated_at = ? WHERE project_id = ?')
      .bind(input.snapshot!, (input.commit_sha ?? '').slice(0, 64), at, projectId));
  }
  await db.batch(statements);
  console.info(JSON.stringify({ event: 'knowledge_saved', project: projectId, summary: hasSummary, snapshot: hasSnapshot, by: ctx.actor.name }));
  return readKnowledge(ctx.env, projectId);
}
