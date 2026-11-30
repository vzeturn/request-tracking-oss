import { forbidden, invalid, nowIso } from '../env';
import type { OrgDto } from '../shared';
import { isStaff, scopedOrg, type Ctx } from './context';

type Row = { id: string; name: string };

const ORG_ID = /^[a-z0-9][a-z0-9-]{1,29}$/;

/** Organisations the actor may know about: all of them for the owner and the agent, only their own otherwise. */
export async function listOrgs(ctx: Ctx): Promise<OrgDto[]> {
  const org = scopedOrg(ctx);
  const { results } = await ctx.env.DB.prepare(
    `SELECT id, name FROM orgs ${org === null ? '' : 'WHERE id = ?'} ORDER BY name`,
  ).bind(...(org === null ? [] : [org])).all<Row>();
  return results.map((row) => ({ id: row.id, name: row.name }));
}

export interface OrgInput { id?: string; name?: string }

/** Adds or renames an organisation. Only the owner decides who exists here. */
export async function saveOrg(ctx: Ctx, input: OrgInput): Promise<OrgDto[]> {
  if (ctx.actor.kind !== 'owner') throw forbidden();
  const id = (input.id ?? '').trim().toLowerCase();
  if (!ORG_ID.test(id)) throw invalid('Mã tổ chức: 2–30 ký tự a-z, 0-9, gạch nối.', { id: 'Mã không hợp lệ.' });
  const name = (input.name ?? '').trim();
  if (name.length < 2 || name.length > 60) throw invalid('Tên tổ chức cần 2–60 ký tự.', { name: '2–60 ký tự.' });
  await ctx.env.DB.prepare(
    'INSERT INTO orgs (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name',
  ).bind(id, name, nowIso()).run();
  return listOrgs(ctx);
}

/** Rejects an organisation id that does not exist, so a typo never creates an organisation nobody can see. */
export async function requireOrg(ctx: Ctx, raw: string | undefined): Promise<string> {
  const id = (raw ?? '').trim().toLowerCase();
  if (!id) throw invalid('Chọn tổ chức.', { org: 'Chọn tổ chức.' });
  const row = await ctx.env.DB.prepare('SELECT id FROM orgs WHERE id = ?').bind(id).first<{ id: string }>();
  if (!row) throw invalid('Tổ chức không tồn tại.', { org: 'Tổ chức không tồn tại.' });
  return row.id;
}

/** The actor's own organisation as people should read it, for the header and the welcome text. */
export async function orgOf(ctx: Ctx): Promise<OrgDto | null> {
  if (isStaff(ctx) || !ctx.actor.org) return null;
  const row = await ctx.env.DB.prepare('SELECT id, name FROM orgs WHERE id = ?').bind(ctx.actor.org).first<Row>();
  return row ? { id: row.id, name: row.name } : { id: ctx.actor.org, name: ctx.actor.org };
}
