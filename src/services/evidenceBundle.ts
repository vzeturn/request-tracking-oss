import { notFound, type Env } from '../env';
import { requestCode } from '../shared';
import { scopedOrg, type Ctx } from './context';
import { decodePayload, loadSigner, signStatement, verifyEnvelope, type DsseEnvelope, type PublicJwk } from './evidenceSign';

/**
 * Evidence bundles (RT-0517, ADR 0075): the hub signs a Statement, keeps the DSSE envelope (and a deploy's SBOM) in R2,
 * indexes it in D1 and writes an `evidence_signed` event on every request the bundle speaks for, with the link of its
 * check page. Deploy bundles come from scripts/deploy.mjs (evidenceDeploy.ts); delivery bundles from every deliver
 * (evidenceDelivery.ts).
 */

export type BundleKind = 'deploy' | 'delivery';

export interface NewBundle {
  /** Set by a caller whose statement must name its own bundle (a deploy's SBOM link); otherwise a fresh UUID. */
  id?: string;
  kind: BundleKind;
  projectId: string;
  requestId: number | null;
  commitSha: string;
  statement: Record<string, unknown>;
  /** CycloneDX JSON of a deploy, stored next to the envelope and referenced by its digest inside the statement. */
  sbom?: string;
  links: number[];
  createdBy: string;
}

export interface StoredBundle { id: string; url: string; digest: string; key_id: string; linked: number[] }

export interface BundleView {
  id: string;
  kind: BundleKind;
  project_id: string;
  requests: Array<{ id: number; code: string }>;
  commit_sha: string;
  created_by: string;
  created_at: string;
  digest: string;
  key_id: string;
  envelope: DsseEnvelope;
  statement: unknown;
  /** The hub's public key that the envelope names; the page re-checks the signature with it in the browser. */
  public_key: PublicJwk | null;
  /** The server's own check of the signature against its current key. */
  verified: boolean;
  has_sbom: boolean;
}

interface BundleRow {
  id: string; kind: BundleKind; project_id: string; request_id: number | null; commit_sha: string; digest: string;
  key_id: string; r2_key: string; sbom_key: string; created_by: string; created_at: string; org: string;
}

const MAX_LINKS = 50;
export const EVIDENCE_EVENT = 'evidence_signed';

export const evidenceUrl = (env: Env, id: string): string => `${(env.PUBLIC_URL ?? '').replace(/\/$/, '')}/evidence/${id}`;

/** Signs and stores a bundle. Throws when the hub has no signing key: callers decide whether that may fail their flow. */
export async function storeBundle(env: Env, input: NewBundle, actor: { name: string; kind: string }): Promise<StoredBundle> {
  const signer = await loadSigner(env);
  if (!signer) throw new Error('EVIDENCE_SIGNING_KEY is not configured.');
  const signed = await signStatement(signer, input.statement);
  const id = input.id ?? crypto.randomUUID();
  const r2Key = `evidence/${id}.dsse.json`;
  const sbomKey = input.sbom ? `evidence/${id}.sbom.cdx.json` : '';
  await env.FILES.put(r2Key, new TextEncoder().encode(JSON.stringify(signed.envelope)).buffer as ArrayBuffer, { httpMetadata: { contentType: 'application/json' } });
  if (input.sbom) await env.FILES.put(sbomKey, new TextEncoder().encode(input.sbom).buffer as ArrayBuffer, { httpMetadata: { contentType: 'application/vnd.cyclonedx+json' } });

  const db = env.DB;
  const ids = [...new Set(input.links)].slice(0, MAX_LINKS);
  const known = ids.length === 0 ? [] : (await db.prepare(`SELECT id FROM requests WHERE id IN (${ids.map(() => '?').join(', ')})`)
    .bind(...ids).all<{ id: number }>()).results.map((r) => r.id);
  const at = new Date().toISOString();
  const url = evidenceUrl(env, id);
  const label = input.kind === 'deploy' ? `Gói bằng chứng deploy ${input.commitSha.slice(0, 12)}` : 'Gói bằng chứng giao việc';
  await db.batch([
    db.prepare(
      `INSERT INTO evidence_bundles (id, kind, project_id, request_id, commit_sha, digest, key_id, r2_key, sbom_key, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, input.kind, input.projectId, input.requestId, input.commitSha, signed.digest, signed.keyId, r2Key, sbomKey, input.createdBy, at),
    ...known.flatMap((rid) => [
      db.prepare('INSERT INTO evidence_links (bundle_id, request_id) VALUES (?, ?)').bind(id, rid),
      db.prepare('INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(rid, actor.name, actor.kind, EVIDENCE_EVENT, `${label}, đã ký (sha256 ${signed.digest.slice(0, 16)}…): ${url}`, at),
    ]),
  ]);
  return { id, url, digest: signed.digest, key_id: signed.keyId, linked: known };
}

async function loadBundle(ctx: Ctx, id: string): Promise<BundleRow> {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw notFound('Không tìm thấy gói bằng chứng');
  const row = await ctx.env.DB.prepare(
    'SELECT b.*, COALESCE(p.org, \'\') AS org FROM evidence_bundles b LEFT JOIN projects p ON p.id = b.project_id WHERE b.id = ?',
  ).bind(id).first<BundleRow>();
  if (!row) throw notFound('Không tìm thấy gói bằng chứng');
  const org = scopedOrg(ctx);
  // A partner sees the bundles of its own organisation's projects, as it sees their requests.
  if (org !== null && row.org !== org) throw notFound('Không tìm thấy gói bằng chứng');
  return row;
}

async function readText(env: Env, key: string): Promise<string> {
  const object = await env.FILES.get(key);
  if (!object) throw new Error(`Evidence object ${key} is missing from R2.`);
  return new TextDecoder().decode(await object.arrayBuffer());
}

/** One bundle with its envelope, the decoded statement and the server's signature check. */
export async function getBundle(ctx: Ctx, id: string): Promise<BundleView> {
  const row = await loadBundle(ctx, id);
  const envelope = JSON.parse(await readText(ctx.env, row.r2_key)) as DsseEnvelope;
  const signer = await loadSigner(ctx.env);
  const publicKey = signer && signer.keyId === row.key_id ? signer.publicJwk : null;
  const { results } = await ctx.env.DB.prepare('SELECT request_id FROM evidence_links WHERE bundle_id = ? ORDER BY request_id')
    .bind(id).all<{ request_id: number }>();
  return {
    id: row.id, kind: row.kind, project_id: row.project_id, commit_sha: row.commit_sha, created_by: row.created_by,
    created_at: row.created_at, digest: row.digest, key_id: row.key_id, envelope, statement: decodePayload(envelope),
    requests: results.map((r) => ({ id: r.request_id, code: requestCode(r.request_id) })),
    public_key: publicKey, verified: publicKey ? await verifyEnvelope(envelope, publicKey) : false, has_sbom: row.sbom_key !== '',
  };
}

/** The CycloneDX SBOM of a deploy bundle, as stored. */
export async function getBundleSbom(ctx: Ctx, id: string): Promise<string> {
  const row = await loadBundle(ctx, id);
  if (!row.sbom_key) throw notFound('Gói này không có SBOM');
  return readText(ctx.env, row.sbom_key);
}

/** The bundles of one request, newest first, for its detail page. */
export async function listRequestBundles(ctx: Ctx, requestId: number): Promise<Array<{ id: string; kind: BundleKind; commit_sha: string; created_at: string }>> {
  const { results } = await ctx.env.DB.prepare(
    `SELECT b.id, b.kind, b.commit_sha, b.created_at FROM evidence_links l JOIN evidence_bundles b ON b.id = l.bundle_id
      WHERE l.request_id = ? ORDER BY b.created_at DESC LIMIT 20`,
  ).bind(requestId).all<{ id: string; kind: BundleKind; commit_sha: string; created_at: string }>();
  return results;
}

/** The public keys that sign bundles, as a JWKS. */
export async function evidenceKeys(env: Env): Promise<{ keys: PublicJwk[] }> {
  const signer = await loadSigner(env);
  return { keys: signer ? [signer.publicJwk] : [] };
}
