import { publicUrl, type DeploymentVars } from '../deployment';
import { requestCode } from '../shared';
import { INTERNAL_EVENT_KINDS } from '../timeline';
import type { Ctx } from './context';
import { evidenceUrl, storeBundle, type StoredBundle } from './evidenceBundle';
import { STATEMENT_TYPE, sha256Hex } from './evidenceSign';
import { acceptanceEvidence } from './acceptanceRunner';

/**
 * The evidence bundle of a delivery (RT-0517): what was delivered (solution, result, verification, tests), the code it
 * shipped (commits and PRs named in the delivery), the project's latest signed deploy, every file of the request with
 * its sha256 (before/after pictures included) and the request's timeline as the session trace. Sealed right after the
 * deliver is stored; a failure is logged and recorded on the request, it never undoes the delivery.
 */

/** The predicate type of a delivery statement: an address under the hub's own PUBLIC_URL. */
export const deliveryPredicate = (env: DeploymentVars): string => `${publicUrl(env)}/evidence/delivery/v1`;

const MAX_FILES = 40;
const MAX_HASH_BYTES = 60 * 1024 * 1024;
const MAX_TRACE = 200;
const MAX_DETAIL = 400;
const COMMIT = /\b[0-9a-f]{7,40}\b/gi;
const PULL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/gi;

interface DeliveredRow {
  id: number; project_id: string; title: string; solution: string | null; result: string | null; verification: string | null;
  partner_check: string | null; test_report: string | null; delivered_at: string | null; started_at: string | null;
}

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** Commit SHAs (with at least one letter and one digit, so plain numbers and words are not taken) and PR links. */
export function shippedRefs(text: string): { commits: string[]; pull_requests: string[] } {
  const commits = [...new Set((text.match(COMMIT) ?? []).map((c) => c.toLowerCase()).filter((c) => /[a-f]/.test(c) && /\d/.test(c)))];
  return { commits: commits.slice(0, 20), pull_requests: [...new Set(text.match(PULL) ?? [])].slice(0, 20) };
}

async function fileDigests(ctx: Ctx, requestId: number) {
  const { results } = await ctx.env.DB.prepare(
    `SELECT a.id, a.filename, a.content_type, a.size, a.r2_key, a.created_at FROM attachments a
       LEFT JOIN comments c ON c.id = a.comment_id
      WHERE a.request_id = ? AND a.draft = 0 AND COALESCE(c.internal, 0) = 0 ORDER BY a.created_at DESC LIMIT ?`,
  ).bind(requestId, MAX_FILES).all<{ id: string; filename: string; content_type: string; size: number; r2_key: string; created_at: string }>();
  let budget = MAX_HASH_BYTES;
  const files = [];
  for (const f of results) {
    let sha256: string | null = null;
    if (f.size <= budget) {
      const object = await ctx.env.FILES.get(f.r2_key);
      if (object) {
        sha256 = await sha256Hex(await object.arrayBuffer());
        budget -= f.size;
      }
    }
    files.push({ id: f.id, filename: f.filename, content_type: f.content_type, size: f.size, added_at: f.created_at, sha256 });
  }
  return files;
}

async function trace(ctx: Ctx, row: DeliveredRow) {
  const since = row.started_at ?? '';
  const { results } = await ctx.env.DB.prepare(
    `SELECT created_at, actor, actor_kind, kind, detail FROM events
      WHERE request_id = ? AND created_at >= ? AND kind NOT IN (${INTERNAL_EVENT_KINDS.map(() => '?').join(', ')})
      ORDER BY id DESC LIMIT ?`,
  ).bind(row.id, since, ...INTERNAL_EVENT_KINDS, MAX_TRACE).all<{ created_at: string; actor: string; actor_kind: string; kind: string; detail: string }>();
  return results.reverse().map((e) => ({ at: e.created_at, actor: e.actor, actor_kind: e.actor_kind, kind: e.kind, detail: clip(e.detail ?? '', MAX_DETAIL) }));
}

/** Builds the Statement of a delivered request. Exported for tests and for the offline verifier's fixtures. */
export async function deliveryStatement(ctx: Ctx, requestId: number): Promise<{ row: DeliveredRow; statement: Record<string, unknown>; commit: string }> {
  const db = ctx.env.DB;
  const row = await db.prepare(
    `SELECT id, project_id, title, solution, result, verification, partner_check, test_report, delivered_at, started_at
       FROM requests WHERE id = ?`,
  ).bind(requestId).first<DeliveredRow>();
  if (!row) throw new Error(`Request ${requestId} not found for its evidence bundle.`);
  const shipped = shippedRefs(`${row.solution ?? ''}\n${row.result ?? ''}`);
  const deploy = await db.prepare(
    "SELECT id, commit_sha, created_at FROM evidence_bundles WHERE project_id = ? AND kind = 'deploy' ORDER BY created_at DESC LIMIT 1",
  ).bind(row.project_id).first<{ id: string; commit_sha: string; created_at: string }>();
  const delivery = {
    solution: row.solution ?? '', result: row.result ?? '', verification: row.verification ?? '', partner_check: row.partner_check ?? '',
    tests: row.test_report ? (JSON.parse(row.test_report) as unknown) : null,
  };
  const code = requestCode(row.id);
  const statement = {
    _type: STATEMENT_TYPE,
    subject: [
      { name: `request:${code}`, digest: { sha256: await sha256Hex(JSON.stringify(delivery)) } },
      ...shipped.commits.map((c) => ({ name: `git:${c}`, digest: { gitCommit: c } })),
    ],
    predicateType: deliveryPredicate(ctx.env),
    predicate: {
      request: { id: row.id, code, title: row.title, project_id: row.project_id },
      delivered_at: row.delivered_at, delivered_by: { name: ctx.actor.name, kind: ctx.actor.kind },
      ...delivery,
      shipped,
      deploy: deploy ? { ...deploy, url: evidenceUrl(ctx.env, deploy.id) } : null,
      files: await fileDigests(ctx, row.id),
      ...(await acceptanceEvidence(db, row.id).then((a) => (a ? { acceptance_checks: a } : {}))), // RT-1050 D
      trace: await trace(ctx, row),
    },
  };
  return { row, statement, commit: shipped.commits[0] ?? deploy?.commit_sha ?? '' };
}

/** Seals the delivery of a request. Never throws: the delivery stands, the failure is logged and left on the request. */
export async function sealDelivery(ctx: Ctx, requestId: number): Promise<StoredBundle | null> {
  try {
    if (!ctx.env.EVIDENCE_SIGNING_KEY) {
      console.warn(JSON.stringify({ event: 'evidence_skipped', request_id: requestId, reason: 'no signing key' }));
      return null;
    }
    const { row, statement, commit } = await deliveryStatement(ctx, requestId);
    return await storeBundle(ctx.env, {
      kind: 'delivery', projectId: row.project_id, requestId, commitSha: commit, statement, links: [requestId], createdBy: ctx.actor.id,
    }, { name: ctx.actor.name, kind: ctx.actor.kind });
  } catch (error) {
    console.error(JSON.stringify({ event: 'evidence_failed', request_id: requestId, error: String(error) }));
    await ctx.env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub', 'agent', 'evidence_failed', ?, ?)")
      .bind(requestId, `Chưa ký được gói bằng chứng giao việc: ${clip(String(error), 300)}`, new Date().toISOString()).run()
      .catch((e: unknown) => console.error(JSON.stringify({ event: 'evidence_failed_event', request_id: requestId, error: String(e) })));
    return null;
  }
}
