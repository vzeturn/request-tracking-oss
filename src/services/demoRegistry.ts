import { forbidden, invalid } from '../env';
import type { Ctx } from './context';
import { DemoSpecError, loginKeys, parseDemoSpec, type DemoSpec } from './demoCrawl';
import { growthPause } from './demoGrowthConfig';

/**
 * Demo registry (RT-1407 slice 1, ADR 0152): per project, the demo the weekly crawler visits. The entry names kit keys of
 * a TEST account, never their values, and is always read-only (the column refuses anything else; the runner aborts every
 * write but the sign-in). Reading is open to the team; changing an entry is for the owner or the iMac (cloud.ts DENIED).
 */

export interface DemoEntry { project: string; spec: DemoSpec; keys: string[]; enabled: boolean; read_only: true; updated_by: string; updated_at: string }
interface DemoRow { project_id: string; spec: string; enabled: number; updated_by: string; updated_at: string }

function entryOf(row: DemoRow): DemoEntry {
  const spec = parseDemoSpec(JSON.parse(row.spec));
  return { project: row.project_id, spec, keys: loginKeys(spec.login), enabled: row.enabled === 1, read_only: true, updated_by: row.updated_by, updated_at: row.updated_at };
}

/** Every entry, or one project's; an unreadable stored entry is reported, not hidden. */
export async function listDemos(ctx: Pick<Ctx, 'env'>, project?: string): Promise<{ demos: DemoEntry[]; broken: Array<{ project: string; error: string }> }> {
  const sql = 'SELECT project_id, spec, enabled, updated_by, updated_at FROM project_demos' + (project ? ' WHERE project_id = ?' : '') + ' ORDER BY project_id';
  const stmt = ctx.env.DB.prepare(sql);
  const { results } = await (project ? stmt.bind(project) : stmt).all<DemoRow>();
  const demos: DemoEntry[] = [];
  const broken: Array<{ project: string; error: string }> = [];
  for (const row of results) {
    try {
      demos.push(entryOf(row));
    } catch (error) {
      console.warn(JSON.stringify({ event: 'demo_spec_unreadable', project: row.project_id, error: String(error) }));
      broken.push({ project: row.project_id, error: String(error instanceof Error ? error.message : error).slice(0, 200) });
    }
  }
  return { demos, broken };
}

export async function getDemoRegistry(ctx: Ctx, input: Record<string, unknown>) {
  if (ctx.actor.kind === 'partner' || ctx.actor.kind === 'viewer') throw forbidden();
  const project = typeof input.project === 'string' && input.project.trim() !== '' ? input.project.trim() : undefined;
  const pause = await growthPause(ctx.env, 'crawl');
  return { ...(await listDemos(ctx, project)), crawl_paused: pause.paused, pause_reason: pause.reason };
}

/** Create or replace one project's entry. Owner or agent only; a cloud pass is refused in cloud.ts. */
export async function setProjectDemo(ctx: Ctx, input: Record<string, unknown>) {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const project = typeof input.project === 'string' ? input.project.trim() : '';
  if (!(await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(project).first())) throw invalid(`Unknown project: ${project || '(none)'}.`);
  if (input.read_only !== undefined && input.read_only !== true) throw invalid('A demo entry is always read_only; the crawler never writes to a demo.');
  let spec: DemoSpec;
  try {
    spec = parseDemoSpec(input.spec);
  } catch (error) {
    if (error instanceof DemoSpecError) throw invalid(error.message);
    throw error;
  }
  const enabled = input.enabled === false ? 0 : 1;
  const now = new Date().toISOString();
  await ctx.env.DB.prepare(
    'INSERT INTO project_demos (project_id, spec, read_only, enabled, updated_by, updated_at) VALUES (?, ?, 1, ?, ?, ?) ' +
    'ON CONFLICT (project_id) DO UPDATE SET spec = excluded.spec, enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at',
  ).bind(project, JSON.stringify(spec), enabled, ctx.actor.name, now).run();
  console.info(JSON.stringify({ event: 'demo_registry_set', project, enabled: enabled === 1, routes: spec.routes.length, actor: ctx.actor.name }));
  return { saved: true, project, enabled: enabled === 1, keys: loginKeys(spec.login), routes: spec.routes.length };
}
