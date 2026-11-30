import { forbidden, invalid, nowIso } from '../env';
import { PROJECT_KINDS, ROLES, type ProjectDto, type Role, type UserDto } from '../shared';
import { isStaff, scopedOrg, type Ctx } from './context';
import { requireOrg } from './orgs';
import { isToolchain, parseToolchain, TOOLCHAINS, type Toolchain } from './toolchains';

type Row = Record<string, unknown>;

/** A project as read here; staff also see the toolchain its work needs (RT-0667, '' = not known). */
/** github (staff only): the repo the cloud clones; '' means the cloud cannot work the project, so the iMac watcher keeps it (RT-1076). */
export type ProjectRead = ProjectDto & { toolchain?: Toolchain | ''; github?: string };

function toProject(row: Row, staff: boolean): ProjectRead {
  const project: ProjectRead = {
    id: row.id as string, name: row.name as string, org: row.org as string,
    description: row.description as string, active: row.active === 1, sort: row.sort as number,
    kind: row.kind === 'dedicated' ? 'dedicated' : 'saas',
  };
  if (staff) {
    project.repo_path = (row.repo_path as string) ?? null;
    project.cost_project_id = (row.cost_project_id as string) ?? null;
    project.toolchain = isToolchain(row.toolchain) ? row.toolchain : '';
    project.github = typeof row.github === 'string' ? row.github : '';
  }
  return project;
}

export async function listProjects(ctx: Ctx, includeInactive = false): Promise<ProjectRead[]> {
  const org = scopedOrg(ctx);
  const where = [includeInactive ? '' : 'active = 1', org === null ? '' : 'org = ?'].filter(Boolean);
  const { results } = await ctx.env.DB.prepare(
    `SELECT * FROM projects ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY sort, name`,
  ).bind(...(org === null ? [] : [org])).all<Row>();
  return results.map((row) => toProject(row, isStaff(ctx)));
}

export interface ProjectInput {
  id?: string; name?: string; org?: string; description?: string; repo_path?: string | null;
  cost_project_id?: string | null; active?: boolean; sort?: number; kind?: string;
  /** RT-0667: web, dotnet, flutter or go picks the routine the hub wakes for its work; '' clears; undefined or null keeps it. */
  toolchain?: string | null;
}

export async function saveProject(ctx: Ctx, input: ProjectInput): Promise<ProjectRead[]> {
  if (!isStaff(ctx)) throw forbidden();
  const id = (input.id ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(id)) throw invalid('Mã dự án: 2–40 ký tự a-z, 0-9, gạch nối.', { id: 'Mã không hợp lệ.' });
  const name = (input.name ?? '').trim();
  if (name.length < 2 || name.length > 80) throw invalid('Tên dự án cần 2–80 ký tự.', { name: '2–80 ký tự.' });
  const org = await requireOrg(ctx, input.org);
  if (input.kind !== undefined && !(PROJECT_KINDS as readonly string[]).includes(input.kind)) {
    throw invalid('Loại dự án phải là saas hoặc dedicated.', { kind: 'Chọn loại dự án.' });
  }
  // An update that leaves kind out keeps the stored one (older MCP callers do not send it).
  const kind = input.kind ?? null;
  const toolchainGiven = input.toolchain !== undefined && input.toolchain !== null;
  const toolchain = toolchainGiven ? parseToolchain(input.toolchain) : null;
  if (toolchainGiven && toolchain === null) {
    throw invalid(`Toolchain phải là một trong ${TOOLCHAINS.join(', ')} hoặc để trống.`, { toolchain: 'Toolchain không hợp lệ.' });
  }
  await ctx.env.DB.prepare(
    `INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at, kind, toolchain)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 'saas'), COALESCE(?, ''))
     ON CONFLICT (id) DO UPDATE SET name = excluded.name, org = excluded.org, description = excluded.description,
       repo_path = excluded.repo_path, cost_project_id = excluded.cost_project_id, active = excluded.active, sort = excluded.sort,
       kind = COALESCE(?, projects.kind), toolchain = COALESCE(?, projects.toolchain)`,
  ).bind(
    id, name, org, (input.description ?? '').trim().slice(0, 500), input.repo_path?.trim() || null,
    input.cost_project_id?.trim() || null, input.active === false ? 0 : 1, Number.isFinite(input.sort) ? input.sort : 0, nowIso(), kind, toolchain, kind, toolchain,
  ).run();
  return listProjects(ctx, true);
}

const toUser = (row: Row): UserDto => ({
  email: row.email as string, name: row.name as string, org: row.org as string,
  role: row.role as Role, active: row.active === 1, org_admin: row.org_admin === 1,
});

export async function listUsers(ctx: Ctx): Promise<UserDto[]> {
  if (ctx.actor.kind !== 'owner') throw forbidden();
  const { results } = await ctx.env.DB.prepare('SELECT * FROM users ORDER BY role, email').all<Row>();
  return results.map(toUser);
}

export interface UserInput { email?: string; name?: string; org?: string; role?: string; active?: boolean; org_admin?: boolean }

export async function saveUser(ctx: Ctx, input: UserInput): Promise<UserDto[]> {
  if (ctx.actor.kind !== 'owner') throw forbidden();
  const email = (input.email ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) throw invalid('E-mail không hợp lệ.', { email: 'E-mail không hợp lệ.' });
  const name = (input.name ?? '').trim();
  if (name.length < 2 || name.length > 80) throw invalid('Tên cần 2–80 ký tự.', { name: '2–80 ký tự.' });
  if (!(ROLES as readonly string[]).includes(input.role ?? '')) throw invalid('Vai trò không hợp lệ.', { role: 'Chọn vai trò.' });
  const active = input.active !== false;
  const org = await requireOrg(ctx, input.org);
  if (email === ctx.actor.id && (input.role !== 'owner' || !active)) {
    throw invalid('Không thể tự hạ quyền hoặc khóa tài khoản của chính mình.');
  }
  // Left out, org_admin keeps its value (cleared on a move to another organisation); only partners are organisation admins (the owner always is).
  const orgAdmin = input.org_admin === undefined ? null : input.org_admin === true && input.role === 'partner' ? 1 : 0;
  await ctx.env.DB.prepare(
    `INSERT INTO users (email, name, org, role, active, org_admin, created_at) VALUES (?, ?, ?, ?, ?, COALESCE(?, 0), ?)
     ON CONFLICT (email) DO UPDATE SET name = excluded.name, org = excluded.org, role = excluded.role, active = excluded.active,
       org_admin = CASE WHEN excluded.role <> 'partner' THEN 0 WHEN ? IS NOT NULL THEN ?
                        WHEN excluded.org <> users.org THEN 0 ELSE users.org_admin END`,
  ).bind(email, name, org, input.role, active ? 1 : 0, orgAdmin, nowIso(), orgAdmin, orgAdmin).run();
  return listUsers(ctx);
}
