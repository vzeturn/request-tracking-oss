import { publicUrl } from '../deployment';
import type { Env } from '../env';
import { AppError } from '../env';
import { DEFAULT_LIMITS, MAX_LIMITS, PROBE_CREATED_BY, PROBE_DAILY_MAX, VERIFY_ORG, mintProbeKey, revokeProbeKey } from '../services/partnerKeys';
import { RATE_LIMITED, UNAUTHORIZED, handlePartnerMcp } from './partner';
import { PARTNER_TOOLS } from './partnerTools';

/**
 * Partner gateway tools of the inspection console (RT-0585, for RT-0523's acceptance check): the partner agent audit log
 * and the per-key limits in force, read only; and a live probe of /mcp/partner (auth refused without a valid key,
 * tools/list with a key, organisation isolation) with a ten-minute key of the owner's own organisation that the probe
 * revokes itself. No key, key hash or request content is ever returned.
 */

type Row = Record<string, unknown>;
type McpResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

const AUDIT_DEFAULT = 50;
const AUDIT_MAX = 200;
const ORG_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEY_ID = /^[a-z0-9]{8}$/;
const OUTCOME = /^[A-Za-z_()]{1,40}$/;

export const PARTNER_INSPECT_TOOLS = [
  {
    name: 'partner_agent_audit',
    description: 'The partner agent gateway (/mcp/partner, RT-0523) as it runs on production: a summary first (rows returned, count per outcome and time span of those rows), then the limits in force (defaults, maxima, the JSON-RPC codes for refused and rate-limited calls), every partner agent key without its secret (organisation, label, per-key limits, expiry, revoked, state, calls today and this hour, total calls) and the newest audit rows (key id, organisation, tool, request id, outcome, error; never the call\'s text). Optional filters: org, key_id, outcome (e.g. "ok", "NOT_FOUND", "RATE_LIMITED", "AUTH_REVOKED"), limit 1-200 (default 50). Read only, logged.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        org: { type: 'string', description: 'Organisation id, e.g. "acme".' },
        key_id: { type: 'string', description: 'The 8-character key id.' },
        outcome: { type: 'string', description: 'Only rows with this outcome.' },
        limit: { type: 'number', description: `Audit rows, 1-${AUDIT_MAX} (default ${AUDIT_DEFAULT}).` },
      },
    },
  },
  {
    name: 'partner_gateway_probe',
    description: `Live check of the partner agent gateway (/mcp/partner) on production, through the same handler: (1) no key and (2) a made-up key are refused with 401; (3) a ten-minute test key of the owner's own organisation "${VERIFY_ORG}" lists the partner tools (tools/list); (4) that key reads a request of its own organisation and (5) is refused a request of another organisation; (6) once revoked it is refused with 401. Returns pass/fail per check, the tool names and the audit rows the probe wrote. The test key is minted and revoked by the hub, never shown, at most ${PROBE_DAILY_MAX} probes a day. No request content is returned. Logged.`,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
] as const;

const json = (value: unknown, isError = false): McpResult =>
  ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

async function logRead(env: Env, tool: string): Promise<void> {
  await env.DB.prepare('INSERT INTO inspect_reads (request_id, tool, attachment_id, actor, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(0, tool, null, 'inspect', new Date().toISOString()).run();
  console.log(JSON.stringify({ event: 'inspect_read', request: 0, tool }));
}

/** Who minted a key, without a person's e-mail. */
const mintedBy = (createdBy: unknown): string => {
  const value = String(createdBy ?? '');
  if (value === PROBE_CREATED_BY) return 'inspect probe';
  return value.startsWith('agent:') ? value : 'owner';
};

function keyState(row: Row, now: number): 'active' | 'revoked' | 'expired' {
  if (row.revoked_at) return 'revoked';
  if (row.expires_at && Date.parse(String(row.expires_at)) <= now) return 'expired';
  return 'active';
}

async function auditView(env: Env, args: Record<string, unknown>, now = Date.now()): Promise<McpResult> {
  const org = typeof args.org === 'string' ? args.org.trim().toLowerCase() : '';
  const keyId = typeof args.key_id === 'string' ? args.key_id.trim() : '';
  const outcome = typeof args.outcome === 'string' ? args.outcome.trim() : '';
  if (org && !ORG_ID.test(org)) return json({ code: 'INVALID', message: 'org must be an organisation id such as "acme".' }, true);
  if (keyId && !KEY_ID.test(keyId)) return json({ code: 'INVALID', message: 'key_id must be the 8-character key id.' }, true);
  if (outcome && !OUTCOME.test(outcome)) return json({ code: 'INVALID', message: 'outcome must be an outcome code such as "ok" or "NOT_FOUND".' }, true);
  const asked = Math.trunc(Number(args.limit));
  const limit = Number.isFinite(asked) && asked > 0 ? Math.min(asked, AUDIT_MAX) : AUDIT_DEFAULT;
  const where: string[] = [];
  const binds: unknown[] = [];
  if (org) { where.push('org = ?'); binds.push(org); }
  if (keyId) { where.push('key_id = ?'); binds.push(keyId); }
  if (outcome) { where.push('outcome = ?'); binds.push(outcome); }
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const audit = (await env.DB.prepare(
    `SELECT id, created_at, key_id, org, tool, request_id, outcome, error FROM partner_agent_audit ${filter} ORDER BY id DESC LIMIT ?`,
  ).bind(...binds, limit).all<Row>()).results ?? [];
  const iso = new Date(now).toISOString();
  const keyWhere: string[] = [];
  const keyBinds: unknown[] = [`d:${iso.slice(0, 10)}`, `h:${iso.slice(0, 13)}`];
  if (org) { keyWhere.push('k.org = ?'); keyBinds.push(org); }
  if (keyId) { keyWhere.push('k.id = ?'); keyBinds.push(keyId); }
  const keys = (await env.DB.prepare(
    `SELECT k.id, k.org, k.label, k.per_hour, k.per_day, k.creates_per_day, k.expires_at, k.revoked_at, k.created_by, k.created_at,
            k.last_used_at, k.calls_total, COALESCE(d.count, 0) AS calls_today, COALESCE(h.count, 0) AS calls_this_hour
       FROM partner_agent_keys k
       LEFT JOIN partner_agent_rate d ON d.key_id = k.id AND d.bucket = ?
       LEFT JOIN partner_agent_rate h ON h.key_id = k.id AND h.bucket = ?
      ${keyWhere.length ? `WHERE ${keyWhere.join(' AND ')}` : ''} ORDER BY k.created_at DESC LIMIT 200`,
  ).bind(...keyBinds).all<Row>()).results ?? [];
  await logRead(env, 'partner_agent_audit');
  const byOutcome: Record<string, number> = {};
  for (const row of audit) byOutcome[String(row.outcome)] = (byOutcome[String(row.outcome)] ?? 0) + 1;
  return json({
    summary: {
      // Counts over the rows returned (the newest `limit` matching rows), not the whole log.
      window_rows: audit.length, window_by_outcome: byOutcome,
      window_newest: audit[0]?.created_at ?? null, window_oldest: audit.at(-1)?.created_at ?? null,
      keys: keys.length, keys_capped_at: 200, active_keys: keys.filter((row) => keyState(row, now) === 'active').length,
      filter: { org: org || null, key_id: keyId || null, outcome: outcome || null, limit },
    },
    limits: {
      defaults: DEFAULT_LIMITS, maxima: MAX_LIMITS,
      windows: 'fixed: calls per UTC hour, calls per UTC day, request creations per UTC day',
      refused_unauthorized: { http: 401, jsonrpc: UNAUTHORIZED }, refused_rate_limited: { http: 429, jsonrpc: RATE_LIMITED, header: 'Retry-After' },
    },
    keys: keys.map(({ created_by: createdBy, ...row }) => ({ ...row, minted_by: mintedBy(createdBy), state: keyState(row, now) })),
    audit,
  });
}

// ---------- the probe ----------

interface Check { name: string; pass: boolean; expected: string; got: string }

async function door(env: Env, token: string | null, body: unknown): Promise<{ status: number; reply: Row | null }> {
  const pending: Promise<unknown>[] = [];
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  const response = await handlePartnerMcp(env, new Request(`${publicUrl(env)}/mcp/partner`, {
    method: 'POST', headers, body: JSON.stringify(body),
  }), (work) => { pending.push(work); });
  await Promise.allSettled(pending);
  const text = await response.text();
  let reply: Row | null = null;
  if (text) {
    try {
      reply = JSON.parse(text) as Row;
    } catch (error) {
      console.warn(JSON.stringify({ event: 'partner_probe_unparsable', status: response.status, error: String(error) }));
    }
  }
  return { status: response.status, reply };
}

const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const getRequest = (id: number) => ({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_request', arguments: { id: `RT-${String(id).padStart(4, '0')}` } } });
const errorCode = (reply: Row | null): number | null => {
  const code = (reply?.error as Row | undefined)?.code;
  return typeof code === 'number' ? code : null;
};
/** A tool result's error code ("NOT_FOUND: …"), or "ok" when the call succeeded. */
const toolOutcome = (reply: Row | null): string => {
  const result = reply?.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
  if (!result) return errorCode(reply) === null ? 'no result' : `jsonrpc ${errorCode(reply)}`;
  if (!result.isError) return 'ok';
  return /^([A-Z_]+):/.exec(result.content?.[0]?.text ?? '')?.[1] ?? 'error';
};

async function sampleRequest(env: Env, ownOrg: boolean): Promise<number | null> {
  const row = await env.DB.prepare(
    `SELECT r.id FROM requests r JOIN projects p ON p.id = r.project_id WHERE ${ownOrg ? 'p.org = ?' : 'p.org <> ?'} ORDER BY r.id DESC LIMIT 1`,
  ).bind(VERIFY_ORG).first<{ id: number }>();
  return row ? Number(row.id) : null;
}

async function probe(env: Env): Promise<McpResult> {
  await logRead(env, 'partner_gateway_probe');
  const checks: Check[] = [];
  const add = (name: string, pass: boolean, expected: string, got: string) => { checks.push({ name, pass, expected, got }); };

  const none = await door(env, null, listTools);
  add('no_key_refused', none.status === 401 && errorCode(none.reply) === UNAUTHORIZED, `HTTP 401, JSON-RPC ${UNAUTHORIZED}`, `HTTP ${none.status}, JSON-RPC ${errorCode(none.reply)}`);
  const madeUp = await door(env, `pak_00000000_${'0'.repeat(64)}`, listTools);
  add('unknown_key_refused', madeUp.status === 401 && errorCode(madeUp.reply) === UNAUTHORIZED, `HTTP 401, JSON-RPC ${UNAUTHORIZED}`, `HTTP ${madeUp.status}, JSON-RPC ${errorCode(madeUp.reply)}`);

  let minted: { key: string; key_id: string };
  try {
    minted = await mintProbeKey(env);
  } catch (error) {
    if (error instanceof AppError) return json({ verdict: 'not_run', code: error.code, message: error.message, checks }, true);
    throw error;
  }
  const expectedTools = PARTNER_TOOLS.map((tool) => tool.name);
  let toolNames: string[] = [];
  try {
    const listed = await door(env, minted.key, listTools);
    toolNames = (((listed.reply?.result as Row | undefined)?.tools ?? []) as Array<{ name?: unknown }>).map((tool) => String(tool.name));
    add('tools_list_with_key', listed.status === 200 && JSON.stringify(toolNames) === JSON.stringify(expectedTools),
      `HTTP 200 and exactly ${expectedTools.join(', ')}`, `HTTP ${listed.status}, ${toolNames.join(', ') || 'no tools'}`);

    const own = await sampleRequest(env, true);
    if (own === null) add('own_org_request_read', false, `a request of "${VERIFY_ORG}" is readable`, `no request of "${VERIFY_ORG}" to try`);
    else {
      const read = await door(env, minted.key, getRequest(own));
      add('own_org_request_read', toolOutcome(read.reply) === 'ok', `get_request RT-${String(own).padStart(4, '0')} → ok`, toolOutcome(read.reply));
    }
    const other = await sampleRequest(env, false);
    if (other === null) add('other_org_request_refused', false, 'a request of another organisation is refused', 'no request of another organisation to try');
    else {
      const read = await door(env, minted.key, getRequest(other));
      const outcome = toolOutcome(read.reply);
      add('other_org_request_refused', outcome === 'NOT_FOUND' || outcome === 'FORBIDDEN',
        `get_request RT-${String(other).padStart(4, '0')} → NOT_FOUND or FORBIDDEN`, outcome);
    }
  } finally {
    await revokeProbeKey(env, minted.key_id);
  }
  const revoked = await door(env, minted.key, listTools);
  add('revoked_key_refused', revoked.status === 401 && errorCode(revoked.reply) === UNAUTHORIZED, `HTTP 401, JSON-RPC ${UNAUTHORIZED}`, `HTTP ${revoked.status}, JSON-RPC ${errorCode(revoked.reply)}`);

  const audit = (await env.DB.prepare(
    'SELECT id, created_at, key_id, org, tool, request_id, outcome, error FROM partner_agent_audit WHERE key_id = ? ORDER BY id',
  ).bind(minted.key_id).all<Row>()).results ?? [];
  const failed = checks.filter((check) => !check.pass).map((check) => check.name);
  return json({
    verdict: failed.length ? 'fail' : 'pass', failed,
    key: { id: minted.key_id, org: VERIFY_ORG, state: 'revoked' },
    checks, tools: toolNames, audit,
  }, failed.length > 0);
}

export async function callPartnerInspectTool(env: Env, name: string, args: Record<string, unknown>): Promise<McpResult | undefined> {
  if (name === 'partner_agent_audit') return auditView(env, args);
  if (name === 'partner_gateway_probe') return probe(env);
  return undefined;
}
