import type { Env } from '../env';
import { deriveCloudPrep } from './cloudPrep';
import { effectiveKitNames } from './sharedKits';

/**
 * RT-1165 C: what one request needs from the session's sandbox, written by the hub (never guessed by the session): the
 * repo and its access, the doors (Access service token header on every one), the keys the request names plus the ones
 * every session needs, and the tools. Built from the request text (deriveCloudPrep), the project kit and the project row.
 * Names only; the fire text carries it as one line, lead.sh preflight checks it.
 */
export interface NeedsManifest { repo: string; doors: string[]; keys: string[]; tools: string[]; missing_in_kit: string[] }

const SAFE_NAME = /^[A-Za-z0-9_.:/-]{1,80}$/;
/** Every session talks to these and needs the Access service token for each (Cloudflare Access is enforced per door, 2026-11-25). */
const DOORS = ['/mcp/dispatch', '/mcp/cloud', '/cloud/*'];
const BASE_KEYS = ['GH_TOKEN'];

export function buildManifest(
  row: Record<string, unknown>, project: { github: string; toolchain: string }, kit: string[],
): NeedsManifest {
  const prep = deriveCloudPrep(row, project, kit);
  const keys = [...new Set([...BASE_KEYS, ...prep.keys])].filter((k) => SAFE_NAME.test(k));
  return { repo: project.github, doors: DOORS, keys, tools: prep.tools.filter((t) => SAFE_NAME.test(t)), missing_in_kit: prep.missing.filter((k) => SAFE_NAME.test(k)) };
}

/** The manifest of request `id`, or null when the request or its project is unknown. */
export async function manifestFor(env: Env, id: number): Promise<NeedsManifest | null> {
  const row = await env.DB.prepare(
    'SELECT project_id, title, description, expected_behavior, acceptance_criteria, location, affected_scope FROM requests WHERE id = ?',
  ).bind(id).first<Record<string, unknown>>();
  if (!row) return null;
  const project = await env.DB.prepare('SELECT github, toolchain FROM projects WHERE id = ?').bind(row.project_id).first<{ github: string; toolchain: string }>();
  if (!project) return null;
  let kit: string[] = [];
  try {
    kit = await effectiveKitNames(env, String(row.project_id)); // own names plus the shared scopes (RT-1304)
  } catch (error) {
    console.warn(JSON.stringify({ event: 'needs_manifest_kit_unreadable', project: row.project_id, error: String(error).slice(0, 120) }));
  }
  return buildManifest(row, project, kit);
}

/** One safe line for the fire text: names only. */
export function manifestLine(m: NeedsManifest): string {
  const part = (label: string, items: string[]): string => `${label}=${items.length ? items.join(',') : 'none'}`;
  return `Needs of this request (hub manifest, names only): ${part('keys', m.keys)}; ${part('missing_in_kit', m.missing_in_kit)}; ` +
    `${part('doors', m.doors)} (each door needs the Access service token headers); ${part('tools', m.tools)}; repo=${m.repo || 'none'} (push). ` +
    'lead.sh checks them first; when it prints PREFLIGHT lines, fix each (request_capability for a key that exists elsewhere, mint it yourself when our own admin keys can) and go on, do not end the session.';
}
