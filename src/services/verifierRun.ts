import { internalDomains } from '../deployment';
import { AppError, invalid, notFound, type Env } from '../env';
import { PARTNER_GROUPS } from './verifiers';

/**
 * RT-1050 B (ADR 0127): the hub runs a registered verifier itself. Only the http invocation can run inside the worker;
 * mcp and dl-agent verifiers are called by the agent following the registry (the gate then names how).
 */

export interface VerifierRow { partner_group: number; name: string; invocation: string; target: string; evidence_kinds: string }
export interface RunEvidence { verifier: string; group: number; passed: boolean; log: string; hash: string; metric_ms: number }

const TIMEOUT_MS = 10_000;
const BODY_CAP = 65_536;

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Read at most BODY_CAP bytes of the body and cancel the rest, so a huge stream cannot fill memory. */
async function readCapped(res: Response): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < BODY_CAP) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  await reader.cancel();
  const out = new Uint8Array(Math.min(size, BODY_CAP));
  let at = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, out.length - at);
    out.set(part, at);
    at += part.length;
    if (at >= out.length) break;
  }
  return out;
}

/**
 * True for hosts a verifier must never call: loopback, private/link-local ranges, internal names and the hub itself.
 * `internal` lists the deployment's own domains (internalDomains: INTERNAL_DOMAINS and the hub's host), each with its subdomains.
 */
export function isInternalHost(host: string, internal: readonly string[] = []): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (internal.some((domain) => h === domain || h.endsWith(`.${domain}`))) return true;
  if (h.includes(':')) return true; // IPv6 literals: not accepted at all
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return /^\d+$/.test(h) || /^0x/i.test(h);
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Run one http verifier: GET its https target; 2xx = pass. Evidence is the status line, latency and a body hash. */
export async function runHttpVerifier(row: VerifierRow, internal: readonly string[]): Promise<RunEvidence> {
  const base = { verifier: row.name, group: row.partner_group };
  if (row.invocation !== 'http') {
    return { ...base, passed: false, log: `${row.invocation} verifier is not runnable from the hub; call ${row.target} yourself`, hash: '', metric_ms: 0 };
  }
  const started = Date.now();
  try {
    if (isInternalHost(new URL(row.target).hostname, internal)) throw new Error('target host is internal');
    const res = await fetch(row.target, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = await readCapped(res);
    const ms = Date.now() - started;
    return { ...base, passed: res.ok, log: `GET ${row.target} -> ${res.status} in ${ms} ms`, hash: await sha256(body), metric_ms: ms };
  } catch (error) {
    return { ...base, passed: false, log: `GET ${row.target} failed: ${error instanceof Error ? error.message : 'unknown error'}`, hash: '', metric_ms: Date.now() - started };
  }
}

export function evidenceLine(e: RunEvidence): string {
  const label = PARTNER_GROUPS[e.group as keyof typeof PARTNER_GROUPS] ?? '';
  return `Bộ kiểm "${e.verifier}" (nhóm ${e.group}, ${label}): ${e.passed ? 'ĐẠT' : 'KHÔNG ĐẠT'}. ${e.log}${e.hash ? `; sha256=${e.hash.slice(0, 16)}` : ''}`;
}

/** MCP run_verifier: run one verifier of a group (by name, or every http one of the project) and return the evidence. */
export async function runVerifierTool(env: Env, input: Record<string, unknown>): Promise<{ results: RunEvidence[]; evidence: string }> {
  const group = Number(input.partner_group);
  if (!Number.isInteger(group) || !(group in PARTNER_GROUPS)) throw invalid('partner_group must be an integer 1-8.');
  const project = typeof input.project === 'string' ? input.project.trim() : '';
  if (project === '') throw invalid('project is required.');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const sql = 'SELECT partner_group, name, invocation, target, evidence_kinds FROM verifiers WHERE project_id = ? AND partner_group = ?' + (name ? ' AND name = ?' : '') + ' ORDER BY name';
  const stmt = env.DB.prepare(sql);
  const { results } = await (name ? stmt.bind(project, group, name) : stmt.bind(project, group)).all<VerifierRow>();
  if (results.length === 0) throw notFound(`No verifier in group ${group} for project ${project}.`);
  const internal = internalDomains(env);
  const runs = await Promise.all(results.map((row) => runHttpVerifier(row, internal)));
  return { results: runs, evidence: runs.map(evidenceLine).join('\n') };
}

export const autoCheckable = (detail: string): AppError => new AppError(
  409, 'AUTO_CHECKABLE',
  'partner_check có bước máy kiểm được, không giao cho đối tác. Hub đã thử chạy bộ kiểm; gọi tay bộ kiểm chưa chạy được ' +
  `(MCP/dl-agent) hoặc sửa bộ kiểm lỗi, ghi bằng chứng vào verification rồi bàn giao lại không partner_check:\n${detail}`,
);
