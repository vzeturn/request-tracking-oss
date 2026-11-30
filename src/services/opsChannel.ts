import { forbidden, invalid, type Env } from '../env';
import { eventStmt, isStaff, stamp, type Ctx } from './context';
import { saveKnowledge } from './knowledge';
import { cloudflareAccounts } from './kitRegistry';
import { fingerprint, openToken, sealToken, vaultMissing, vaultReady } from './opsVault';
import { resolveOpsTransport, selfConsoleTransport, type OpsTransport } from './opsTransport';

/**
 * Project handover to the hub (ADR 0027): after every finished feature or fix a project's session hands the hub its
 * refreshed brief, its admin console (MCP url + root key) and which console tools the hub may use. Partners never
 * see or change any of it; the key is stored sealed and never read back.
 */

const RUNBOOK_MAX = 8_000;
const CHANGES_MAX = 4_000;
const TOKEN_MAX = 4_096;
const TOOLS_MAX = 200;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;

/** `owner_mode`: set per run while the AI acts as the owner (RT-0712); never stored in a handover. */
export interface ToolPolicy { read_tools: string[]; write_tools: string[]; blocked_tools: string[]; owner_mode?: boolean; full_access?: boolean; read_only?: boolean }

/** Name words of a tool that changes something; checked before the read words, so `db_execute` is a write. */
const WRITE_WORDS = /(^|_)(execute|exec|delete|remove|drop|create|add|update|set|put|patch|retry|discard|revoke|rotate|migrate|action|send|issue|cancel|void|refund|pay|charge|deploy|reset|requeue|write|import|apply|approve|reject|grant|enable|disable|restart|run|trigger|sync|push|publish|upload|edit|merge|close|assign|change|save|post|mark|seal|release|confirm|transfer|move|clear|purge|restore|step|test)(_|$)/i;
/** Name words of a tool that only reads. */
const READ_WORDS = /(^|_)(get|list|search|find|read|show|describe|inspect|query|view|lookup|check|health|status|info|overview|diagnose|recent|history|catalog|audit|log|logs|count|stats|state|summary|metrics|version|ping|probe|schema|report|file|changes|config|whoami|tenants|alerts|signins|paths)(_|$)/i;

export type ToolClass = 'read' | 'write' | 'blocked';

/** True when the tool's name carries a write word (RT-1512: a grant never adds such a tool to read_tools). */
export const hasWriteWord = (name: string): boolean => WRITE_WORDS.test(name);

/**
 * How the hub treats one console tool. Declared lists first (blocked wins). Without full access an undeclared tool is
 * not offered (null). With full access (RT-0857) an undeclared tool is classed by its name: a write word makes it a
 * write, a read word a read, anything else a write (the safe side: a look-up or a read-only check never gets it).
 */
export function classifyTool(policy: ToolPolicy, name: string): ToolClass | null {
  if (policy.blocked_tools.includes(name)) return 'blocked';
  if (policy.write_tools.includes(name)) return 'write';
  if (policy.read_tools.includes(name)) return 'read';
  if (!policy.full_access) return null;
  if (WRITE_WORDS.test(name)) return 'write';
  return READ_WORDS.test(name) ? 'read' : 'write';
}

/** What anyone may read about a project's ops channel: never the key, only that one is there. */
export interface ProjectOps {
  project_id: string; mcp_url: string; token: string; token_fingerprint: string; token_updated_at: string;
  policy: ToolPolicy; runbook: string; version: number; updated_at: string; updated_by: string;
}

/**
 * The channel as the ops agent uses it, with the opened key. Never returned through an API. `transport` is how the hub
 * reaches it (opsTransport, RT-0607); absent on hand-built channels, which then go over plain fetch.
 */
export interface OpsChannel {
  projectId: string; mcpUrl: string; token: string; policy: ToolPolicy; runbook: string; version: number; transport?: OpsTransport;
}

interface Row {
  project_id: string; mcp_url: string; token_cipher: string; token_fingerprint: string; token_updated_at: string;
  tool_policy: string; runbook: string; version: number; updated_at: string; updated_by: string;
}

export interface HandoverInput {
  project_id?: unknown; summary?: unknown; mcp_url?: unknown; mcp_token?: unknown; read_tools?: unknown;
  write_tools?: unknown; blocked_tools?: unknown; runbook?: unknown; changes?: unknown;
}

const EMPTY_POLICY: ToolPolicy = { read_tools: [], write_tools: [], blocked_tools: [] };

export function parsePolicy(raw: string): ToolPolicy {
  try {
    const value = JSON.parse(raw || '{}') as Partial<ToolPolicy>;
    const list = (items: unknown): string[] => (Array.isArray(items) ? items.filter((t): t is string => typeof t === 'string') : []);
    return { read_tools: list(value.read_tools), write_tools: list(value.write_tools), blocked_tools: list(value.blocked_tools) };
  } catch (error) {
    console.error(JSON.stringify({ event: 'ops_policy_unreadable', error: String(error) }));
    return EMPTY_POLICY;
  }
}

function toolList(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > TOOLS_MAX || value.some((t) => typeof t !== 'string' || !TOOL_NAME.test(t))) {
    throw invalid(`${field} phải là danh sách tên công cụ (tối đa ${TOOLS_MAX}).`, { [field]: 'Tên công cụ không hợp lệ.' });
  }
  return [...new Set(value as string[])];
}

/** Blocked wins: a tool named blocked is taken out of the read and write lists. */
export function cleanPolicy(policy: ToolPolicy): ToolPolicy {
  const blocked = new Set(policy.blocked_tools);
  const write = policy.write_tools.filter((t) => !blocked.has(t));
  const read = policy.read_tools.filter((t) => !blocked.has(t) && !write.includes(t));
  return { read_tools: read, write_tools: write, blocked_tools: [...blocked] };
}

function httpsUrl(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid('mcp_url không hợp lệ.', { mcp_url: 'Cần địa chỉ https đầy đủ.' });
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw invalid('mcp_url phải là https và không chứa tài khoản.', { mcp_url: 'Chỉ nhận https.' });
  return url.toString();
}

const toOps = (row: Row): ProjectOps => ({
  project_id: row.project_id, mcp_url: row.mcp_url,
  token: `đã có khoá, cập nhật lúc ${row.token_updated_at}`, token_fingerprint: row.token_fingerprint, token_updated_at: row.token_updated_at,
  policy: parsePolicy(row.tool_policy), runbook: row.runbook, version: row.version, updated_at: row.updated_at, updated_by: row.updated_by,
});

const readRow = (env: Env, projectId: string): Promise<Row | null> =>
  env.DB.prepare('SELECT * FROM project_ops WHERE project_id = ?').bind(projectId).first<Row>();

/** Team only: what the hub holds for a project (no key), or one line per project without an id. */
export async function getProjectOps(ctx: Ctx, projectId: string): Promise<ProjectOps | null | Record<string, unknown>[]> {
  if (!isStaff(ctx)) throw forbidden();
  if (projectId) {
    const row = await readRow(ctx.env, projectId);
    return row ? { ...toOps(row), cloudflare_accounts: await cloudflareAccounts(ctx.env) } as ProjectOps : null;
  }
  const { results } = await ctx.env.DB.prepare(
    `SELECT p.id AS project_id, p.name, o.version, o.updated_at, o.token_fingerprint FROM projects p
     LEFT JOIN project_ops o ON o.project_id = p.id WHERE p.active = 1 ORDER BY p.sort, p.name`,
  ).all<Record<string, unknown>>();
  return results;
}

/** RT-1674: the tool policy the acceptance/ops assistant holds for a project, with no key (read only, for the inspect console). */
export async function readToolPolicy(env: Env, projectId: string): Promise<{ project_id: string; version: number; updated_at: string; policy: ToolPolicy } | null> {
  const row = await readRow(env, projectId);
  if (!row) return null;
  return { project_id: projectId, version: row.version, updated_at: row.updated_at, policy: cleanPolicy(parsePolicy(row.tool_policy)) };
}

/** For the ops agent alone: the channel with its key opened. */
export async function loadOpsChannel(env: Env, projectId: string): Promise<OpsChannel | null> {
  const row = await readRow(env, projectId);
  if (!row) return null;
  return {
    projectId, mcpUrl: row.mcp_url, token: await openToken(env, projectId, row.token_cipher),
    policy: cleanPolicy(parsePolicy(row.tool_policy)), runbook: row.runbook, version: row.version,
    // The hub's own console is served in-process (RT-1512); every other channel goes through the chooser.
    transport: selfConsoleTransport(env, projectId, row.mcp_url) ?? await resolveOpsTransport(env, projectId),
  };
}

/**
 * Owner or agent only. The first handover must carry mcp_url and mcp_token; later ones may leave out what did not
 * change. The handover is recorded as an internal event on the project's most recently updated request.
 */
export async function handoverProject(ctx: Ctx, input: HandoverInput): Promise<ProjectOps> {
  if (!isStaff(ctx)) throw forbidden();
  if (!vaultReady(ctx.env)) throw vaultMissing();
  const projectId = typeof input.project_id === 'string' ? input.project_id.trim() : '';
  const db = ctx.env.DB;
  const project = await db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').bind(projectId).first();
  if (!project) throw invalid('Không có dự án này.', { project_id: 'Mã dự án không tồn tại.' });
  const previous = await readRow(ctx.env, projectId);
  const token = typeof input.mcp_token === 'string' ? input.mcp_token.trim() : '';
  if (token.length > TOKEN_MAX) throw invalid(`mcp_token tối đa ${TOKEN_MAX} ký tự.`);
  if (!previous && (!input.mcp_url || !token)) throw invalid('Lần bàn giao đầu cần mcp_url và mcp_token.', { mcp_token: 'Bắt buộc lần đầu.' });
  const url = input.mcp_url !== undefined && input.mcp_url !== '' ? httpsUrl(input.mcp_url) : previous!.mcp_url;
  const runbook = typeof input.runbook === 'string' ? input.runbook.trim() : previous?.runbook ?? '';
  if (runbook.length > RUNBOOK_MAX) throw invalid(`runbook tối đa ${RUNBOOK_MAX} ký tự.`, { runbook: 'Quá dài.' });
  const changes = typeof input.changes === 'string' ? input.changes.trim() : '';
  if (changes.length > CHANGES_MAX) throw invalid(`changes tối đa ${CHANGES_MAX} ký tự.`, { changes: 'Quá dài.' });
  const old = previous ? parsePolicy(previous.tool_policy) : EMPTY_POLICY;
  const policy = cleanPolicy({
    read_tools: toolList(input.read_tools, 'read_tools') ?? old.read_tools,
    write_tools: toolList(input.write_tools, 'write_tools') ?? old.write_tools,
    blocked_tools: toolList(input.blocked_tools, 'blocked_tools') ?? old.blocked_tools,
  });
  if (typeof input.summary === 'string') await saveKnowledge(ctx, { project_id: projectId, summary: input.summary });
  const at = stamp();
  const cipher = token ? await sealToken(ctx.env, projectId, token) : previous!.token_cipher;
  const print = token ? await fingerprint(token) : previous!.token_fingerprint;
  const tokenAt = token ? at : previous!.token_updated_at;
  const version = (previous?.version ?? 0) + 1;
  const latest = await db.prepare('SELECT id FROM requests WHERE project_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1')
    .bind(projectId).first<number>('id');
  const detail = [
    `Bàn giao vận hành phiên bản ${version}${token ? ` · khoá mới …${print}` : ''} · ${policy.read_tools.length} công cụ đọc, ${policy.write_tools.length} công cụ ghi, ${policy.blocked_tools.length} bị chặn`,
    changes,
  ].filter(Boolean).join('\n').slice(0, 2000);
  await db.batch([
    db.prepare(
      `INSERT INTO project_ops (project_id, mcp_url, token_cipher, token_fingerprint, token_updated_at, tool_policy, runbook, version, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET mcp_url = excluded.mcp_url, token_cipher = excluded.token_cipher,
         token_fingerprint = excluded.token_fingerprint, token_updated_at = excluded.token_updated_at, tool_policy = excluded.tool_policy,
         runbook = excluded.runbook, version = excluded.version, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).bind(projectId, url, cipher, print, tokenAt, JSON.stringify(policy), runbook, version, at, ctx.actor.name),
    ...(latest ? [eventStmt(ctx, latest, 'ops_handover', detail, at)] : []),
  ]);
  console.info(JSON.stringify({ event: 'ops_handover', project: projectId, version, new_token: Boolean(token), by: ctx.actor.name }));
  return toOps((await readRow(ctx.env, projectId))!);
}
