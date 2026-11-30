import { internalDomains } from '../deployment';
import { forbidden, invalid, notFound } from '../env';
import type { Ctx } from './context';
import { isInternalHost } from './verifierRun';

/**
 * Verifier registry (RT-1050 slice A, ADR 0124): which automated verifiers can check each partner_check group.
 * Registry only; nothing here decides delivery or classifies requests.
 */

export const PARTNER_GROUPS = {
  1: 'peripherals',
  2: 'mobile app on a real device',
  3: 'email to inbox',
  4: 'on-prem Windows install',
  5: 'reconcile vs legacy system',
  6: 'UI/design review',
  7: 'third-party gateway (VNPT/MISA)',
  8: 'MFA/Access login',
} as const;
export const INVOCATIONS = ['mcp', 'http', 'dl-agent'] as const;
export const EVIDENCE_KINDS = ['image', 'log', 'metric', 'hash'] as const;
export type Invocation = (typeof INVOCATIONS)[number];
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export interface Verifier {
  partner_group: number; group_label: string; name: string; project_id: string;
  invocation: Invocation; target: string; evidence_kinds: EvidenceKind[]; updated_at: string;
}
interface Row {
  partner_group: number; name: string; project_id: string; invocation: Invocation; target: string; evidence_kinds: string; updated_at: string;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/;

function toDto(row: Row): Verifier {
  return {
    partner_group: row.partner_group,
    group_label: PARTNER_GROUPS[row.partner_group as keyof typeof PARTNER_GROUPS] ?? '',
    name: row.name, project_id: row.project_id, invocation: row.invocation, target: row.target,
    evidence_kinds: row.evidence_kinds.split(',').filter(Boolean) as EvidenceKind[], updated_at: row.updated_at,
  };
}

function groupOf(value: unknown): number {
  const group = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof group !== 'number' || !Number.isInteger(group) || !(group in PARTNER_GROUPS)) {
    throw invalid('partner_group must be an integer 1-8 (a partner_check group).');
  }
  return group;
}

function nameOf(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!NAME_RE.test(name)) throw invalid('name must be 1-80 characters: letters, digits, space, dot, underscore, hyphen.');
  return name;
}

function checkTarget(invocation: Invocation, raw: unknown, internal: readonly string[]): string {
  const target = typeof raw === 'string' ? raw.trim() : '';
  if (target === '' || target.length > 300 || /\s/.test(target)) throw invalid('target must be 1-300 characters without spaces.');
  if (invocation === 'http') {
    let url: URL;
    try {
      url = new URL(target);
    } catch (error) {
      throw invalid(`target must be an absolute https URL for http (${error instanceof Error ? error.message : 'unparsable'}).`);
    }
    if (url.protocol !== 'https:') throw invalid('target must be an https URL for http.');
    if (isInternalHost(url.hostname, internal)) throw invalid('target must be a public host, not localhost, a private address or the hub.');
    if (url.username || url.password || /(token|key|secret|password|sig)=/i.test(url.search)) {
      throw invalid('target must not embed credentials; the registry stores references only.');
    }
  }
  return target;
}

function checkKinds(raw: unknown): EvidenceKind[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > EVIDENCE_KINDS.length) {
    throw invalid('evidence_kinds must be a non-empty array of image|log|metric|hash.');
  }
  const kinds = [...new Set(raw.map(String))];
  const bad = kinds.filter((kind) => !(EVIDENCE_KINDS as readonly string[]).includes(kind));
  if (bad.length > 0) throw invalid(`Unknown evidence kind: ${bad.join(', ')}. Use image|log|metric|hash.`);
  return kinds as EvidenceKind[];
}

function requireWriter(ctx: Ctx): void {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
}

/** Read: all verifiers, or those of one group. Open to the team (not the partner). */
export async function listVerifiers(ctx: Ctx, input: Record<string, unknown>): Promise<{ verifiers: Verifier[] }> {
  if (ctx.actor.kind === 'partner') throw forbidden();
  const hasGroup = input.partner_group !== undefined && input.partner_group !== null;
  const group = hasGroup ? groupOf(input.partner_group) : null;
  const sql = 'SELECT partner_group, name, project_id, invocation, target, evidence_kinds, updated_at FROM verifiers' +
    (group === null ? '' : ' WHERE partner_group = ?') + ' ORDER BY partner_group, name';
  const stmt = ctx.env.DB.prepare(sql);
  const { results } = await (group === null ? stmt : stmt.bind(group)).all<Row>();
  return { verifiers: results.map(toDto) };
}

/** Create or replace the verifier (partner_group, name). Owner or agent only. */
export async function upsertVerifier(ctx: Ctx, input: Record<string, unknown>): Promise<{ verifier: Verifier; created: boolean }> {
  requireWriter(ctx);
  const group = groupOf(input.partner_group);
  const name = nameOf(input.name);
  const projectId = typeof input.project === 'string' ? input.project.trim() : '';
  if (projectId === '') throw invalid('project is required.');
  const project = await ctx.env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(projectId).first();
  if (!project) throw invalid(`Unknown project: ${projectId}.`);
  const invocation = input.invocation;
  if (!(INVOCATIONS as readonly unknown[]).includes(invocation)) throw invalid('invocation must be mcp, http or dl-agent.');
  const target = checkTarget(invocation as Invocation, input.target, internalDomains(ctx.env));
  const kinds = checkKinds(input.evidence_kinds);
  const now = new Date().toISOString();
  const existing = await ctx.env.DB.prepare('SELECT id FROM verifiers WHERE partner_group = ? AND name = ?').bind(group, name).first();
  await ctx.env.DB.prepare(
    'INSERT INTO verifiers (partner_group, name, project_id, invocation, target, evidence_kinds, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT (partner_group, name) DO UPDATE SET project_id = excluded.project_id, invocation = excluded.invocation, ' +
    'target = excluded.target, evidence_kinds = excluded.evidence_kinds, updated_at = excluded.updated_at',
  ).bind(group, name, projectId, invocation, target, kinds.join(','), now, now).run();
  const verifier = toDto({ partner_group: group, name, project_id: projectId, invocation: invocation as Invocation, target, evidence_kinds: kinds.join(','), updated_at: now });
  return { verifier, created: !existing };
}

/** Remove one verifier. Owner or agent only; an unknown group is invalid, an unknown name is not found. */
export async function deleteVerifier(ctx: Ctx, input: Record<string, unknown>): Promise<{ deleted: true }> {
  requireWriter(ctx);
  const group = groupOf(input.partner_group);
  const name = nameOf(input.name);
  const res = await ctx.env.DB.prepare('DELETE FROM verifiers WHERE partner_group = ? AND name = ?').bind(group, name).run();
  if (Number(res.meta?.changes ?? 0) === 0) throw notFound(`No verifier "${name}" in group ${group}.`);
  return { deleted: true };
}
