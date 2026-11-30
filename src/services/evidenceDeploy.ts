import { z } from 'zod';
import { publicUrl } from '../deployment';
import { invalid, type Env } from '../env';
import { parseRequestCode, requestCode } from '../shared';
import { storeBundle } from './evidenceBundle';
import { STATEMENT_TYPE, sha256Hex } from './evidenceSign';

/**
 * Deploy provenance (RT-0517, ADR 0075). `pnpm deploy` (scripts/deploy.mjs) builds, tests and deploys, then sends what
 * it did here with the ingest token; the hub turns it into a SLSA v1 provenance Statement whose subject is the bundled
 * Worker, keeps the CycloneDX SBOM next to it (referenced by digest), signs it and links it to the requests the deploy
 * shipped: the RT codes in the commits since the project's previous signed deploy, plus any named explicitly.
 */

export const SLSA_PROVENANCE = 'https://slsa.dev/provenance/v1';
/** The SLSA build type of a Worker deploy, under the hub's own address (`hub` = publicUrl). */
export const buildType = (hub: string): string => `${hub}/build/wrangler-deploy/v1`;

const SHA1 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const CODE = /\bRT-(\d{3,5})\b/gi;
/** Commits taken when the previous deploy is not in the list (the first signed deploy of a project). */
const FIRST_DEPLOY_COMMITS = 30;
const MAX_SBOM_BYTES = 2 * 1024 * 1024;

const count = z.number().int().min(0).max(1_000_000);
const deployBody = z.object({
  project_id: z.string().regex(/^[a-z0-9-]{1,60}$/),
  repository: z.url().max(300),
  commit_sha: z.string().regex(SHA1),
  dirty: z.boolean(),
  worker: z.object({ name: z.string().min(1).max(100), version_id: z.string().max(100), sha256: z.string().regex(SHA256) }),
  build: z.object({
    command: z.string().min(1).max(500), builder: z.string().regex(/^[a-z0-9-]{1,40}$/),
    started_at: z.iso.datetime(), finished_at: z.iso.datetime(),
    tools: z.record(z.string().max(40), z.string().max(80)).default({}),
  }),
  lockfile_sha256: z.string().regex(SHA256),
  bootstrap_sha256: z.string().regex(SHA256).optional(),
  tests: z.object({ command: z.string().min(1).max(300), passed: count, failed: count, skipped: count.default(0) }),
  audit: z.object({ critical: count, high: count, moderate: count, low: count }).optional(),
  commits: z.array(z.object({ sha: z.string().regex(SHA1), subject: z.string().max(500) })).max(500).default([]),
  requests: z.array(z.string().max(20)).max(50).default([]),
  sbom: z.object({ bomFormat: z.literal('CycloneDX'), specVersion: z.string(), components: z.array(z.unknown()) }).loose(),
});
export type DeployEvidence = z.infer<typeof deployBody>;

export interface DeployResult { id: string; url: string; linked: string[] }

/** The request ids a deploy shipped: RT codes in its new commits (this project only) and the ones named outright. */
async function shippedRequests(env: Env, body: DeployEvidence): Promise<number[]> {
  const previous = await env.DB.prepare(
    "SELECT commit_sha FROM evidence_bundles WHERE project_id = ? AND kind = 'deploy' ORDER BY created_at DESC LIMIT 1",
  ).bind(body.project_id).first<string>('commit_sha');
  const stop = previous ? body.commits.findIndex((c) => c.sha === previous) : -1;
  const fresh = stop >= 0 ? body.commits.slice(0, stop) : body.commits.slice(0, FIRST_DEPLOY_COMMITS);
  const fromCommits = [...new Set(fresh.flatMap((c) => [...c.subject.matchAll(CODE)].map((m) => Number(m[1]))))];
  const own = fromCommits.length === 0 ? [] : (await env.DB.prepare(
    `SELECT id FROM requests WHERE project_id = ? AND id IN (${fromCommits.map(() => '?').join(', ')})`,
  ).bind(body.project_id, ...fromCommits).all<{ id: number }>()).results.map((r) => r.id);
  const named = body.requests.map(parseRequestCode).filter((id): id is number => id !== null);
  return [...new Set([...named, ...own])].sort((a, b) => a - b);
}

export function provenanceStatement(body: DeployEvidence, sbomDigest: string, sbomUrl: string, hub: string): Record<string, unknown> {
  const dependencies: Array<Record<string, unknown>> = [
    { uri: `git+${body.repository}@${body.commit_sha}`, digest: { gitCommit: body.commit_sha } },
    { name: 'pnpm-lock.yaml', digest: { sha256: body.lockfile_sha256 } },
  ];
  if (body.bootstrap_sha256) dependencies.push({ name: 'web/public/cloud/bootstrap.sh', digest: { sha256: body.bootstrap_sha256 } });
  return {
    _type: STATEMENT_TYPE,
    subject: [{ name: `worker:${body.worker.name}`, digest: { sha256: body.worker.sha256 } }],
    predicateType: SLSA_PROVENANCE,
    predicate: {
      buildDefinition: {
        buildType: buildType(hub),
        externalParameters: { repository: body.repository, ref: body.commit_sha, command: body.build.command, dirty: body.dirty },
        internalParameters: { tools: body.build.tools },
        resolvedDependencies: dependencies,
      },
      runDetails: {
        builder: { id: `${hub}/builders/${body.build.builder}` },
        metadata: { invocationId: body.worker.version_id, startedOn: body.build.started_at, finishedOn: body.build.finished_at },
        byproducts: [
          { name: 'sbom.cdx.json', uri: sbomUrl, mediaType: 'application/vnd.cyclonedx+json', digest: { sha256: sbomDigest } },
          { name: 'tests', annotations: body.tests },
          ...(body.audit ? [{ name: 'pnpm-audit', annotations: body.audit }] : []),
        ],
      },
    },
  };
}

/** Signs and stores a deploy's provenance and SBOM; returns the bundle and the requests it was linked to. */
export async function ingestDeployEvidence(env: Env, input: unknown): Promise<DeployResult> {
  const parsed = deployBody.safeParse(input);
  if (!parsed.success) throw invalid(`Bằng chứng deploy không hợp lệ: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const body = parsed.data;
  const project = await env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(body.project_id).first<string>('id');
  if (!project) throw invalid(`Không có dự án ${body.project_id}.`);
  const sbom = JSON.stringify(body.sbom);
  if (sbom.length > MAX_SBOM_BYTES) throw invalid('SBOM quá lớn (tối đa 2 MB).');
  const links = await shippedRequests(env, body);
  const id = crypto.randomUUID();
  const sbomUrl = `${(env.PUBLIC_URL ?? '').replace(/\/$/, '')}/api/evidence/${id}/sbom`;
  const stored = await storeBundle(env, {
    id, kind: 'deploy', projectId: body.project_id, requestId: null, commitSha: body.commit_sha,
    statement: provenanceStatement(body, await sha256Hex(sbom), sbomUrl, publicUrl(env)), sbom, links, createdBy: `deploy:${body.build.builder}`,
  }, { name: `Deploy (${body.build.builder})`, kind: 'agent' });
  console.info(JSON.stringify({ event: 'deploy_evidence', project_id: body.project_id, bundle: stored.id, commit: body.commit_sha, linked: stored.linked.length }));
  return { id: stored.id, url: stored.url, linked: stored.linked.map(requestCode) };
}
