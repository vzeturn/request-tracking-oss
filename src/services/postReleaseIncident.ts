import type { Actor, Env } from '../env';
import { TERMINAL_STATUSES, requestCode } from '../shared';
import { getBundle } from './evidenceBundle';
import { createRequest } from './requests';
import type { Ctx } from './context';
import type { ProbeResult, SentryIssue } from './postReleaseSignals';

/**
 * What the hub files when a post-release watch regresses (RT-1050 F, ADR 0138): a rollback plan (a recorded decision,
 * never executed here: the Worker holds no Fly or Cloudflare deploy keys and must not) and one incident request.
 */

export const POST_RELEASE_ACTOR: Actor = { kind: 'agent', id: 'system:post-release', name: 'Hub (giám sát sau phát hành)', source: 'mcp' };

export interface RollbackPlan {
  available: boolean;
  /** Who runs it. Always the deploying session or the iMac: the hub only decides and files the plan. */
  execute_by: 'deploying session or iMac';
  project_id: string;
  from: { commit: string; bundle_id: string };
  to: { commit: string; bundle_id: string; cloudflare_version_id: string | null; fly_release: string | null } | null;
  note: string;
  steps: string[];
}

export interface WatchFacts { id: number; request_id: number; project_id: string; deploy_ref: string; deploy_bundle_id: string; release_at: string }

interface PrevDeploy { id: string; commit_sha: string }

/** Pulls the Cloudflare version and the Fly release out of a deploy provenance statement, when it names them. */
export function versionsOf(statement: unknown): { cloudflare_version_id: string | null; fly_release: string | null } {
  const predicate = (statement as { predicate?: { runDetails?: { metadata?: { invocationId?: unknown }; byproducts?: unknown } } } | null)?.predicate;
  const invocation = predicate?.runDetails?.metadata?.invocationId;
  const byproducts = Array.isArray(predicate?.runDetails?.byproducts) ? predicate?.runDetails?.byproducts as Array<Record<string, unknown>> : [];
  const fly = byproducts.find((item) => item?.name === 'fly-release');
  const flyVersion = (fly?.annotations as { release?: unknown; version?: unknown } | undefined);
  const release = flyVersion?.release ?? flyVersion?.version;
  return {
    cloudflare_version_id: typeof invocation === 'string' && invocation !== '' ? invocation : null,
    fly_release: typeof release === 'string' || typeof release === 'number' ? String(release) : null,
  };
}

/** The deploy before the watched one, from the signed deploy bundles of the project. */
async function previousDeploy(env: Env, watch: WatchFacts): Promise<PrevDeploy | null> {
  const anchor = watch.deploy_bundle_id !== ''
    ? await env.DB.prepare('SELECT created_at FROM evidence_bundles WHERE id = ?').bind(watch.deploy_bundle_id).first<string>('created_at')
    : null;
  return env.DB.prepare(
    "SELECT id, commit_sha FROM evidence_bundles WHERE project_id = ? AND kind = 'deploy' AND created_at < ? AND commit_sha <> ? AND commit_sha <> '' ORDER BY created_at DESC LIMIT 1",
  ).bind(watch.project_id, anchor ?? watch.release_at, watch.deploy_ref).first<PrevDeploy>();
}

/** The rollback plan of a regressed watch. Reads evidence only; every failure degrades to a plan with unknown versions. */
export async function buildRollbackPlan(ctx: Ctx, watch: WatchFacts): Promise<RollbackPlan> {
  const from = { commit: watch.deploy_ref, bundle_id: watch.deploy_bundle_id };
  const base = { execute_by: 'deploying session or iMac' as const, project_id: watch.project_id, from };
  const prev = await previousDeploy(ctx.env, watch);
  if (!prev) {
    return { ...base, available: false, to: null, note: 'No earlier signed deploy of this project is known: pick the last good release by hand.', steps: [
      `Find the last good release of ${watch.project_id} (fly releases / wrangler versions list) and roll back to it.`,
    ] };
  }
  let versions: { cloudflare_version_id: string | null; fly_release: string | null } = { cloudflare_version_id: null, fly_release: null };
  let note = 'Rollback target is the previous signed deploy of the project.';
  try {
    versions = versionsOf((await getBundle(ctx, prev.id)).statement);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'post_release_plan_bundle_unreadable', bundle: prev.id, error: error instanceof Error ? error.message : String(error) }));
    note += ' Its evidence statement could not be read, so the version ids are unknown.';
  }
  const steps = [
    versions.cloudflare_version_id
      ? `Cloudflare: wrangler rollback ${versions.cloudflare_version_id} --message "post-release regression ${requestCode(watch.request_id)}"`
      : 'Cloudflare: wrangler versions list, then wrangler rollback <version of the previous deploy> (version id not in the evidence).',
    versions.fly_release
      ? `Fly: redeploy the image of release v${versions.fly_release} (fly releases --image, then fly deploy --image <image>).`
      : 'Fly (only if the project runs there): fly releases --image, then fly deploy --image <image of the previous release>.',
    `Git: previous deploy commit ${prev.commit_sha}; after the rollback record it with confirm_rollback.`,
  ];
  return { ...base, available: true, to: { commit: prev.commit_sha, bundle_id: prev.id, ...versions }, note, steps };
}

export interface IncidentEvidence {
  reasons: string[];
  probe_failures: ProbeResult[];
  sentry_issues: SentryIssue[];
  error_rate?: { events: number; per_hour: number; baseline_per_hour: number };
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

function description(watch: WatchFacts, plan: RollbackPlan, evidence: IncidentEvidence): string {
  const lines = [
    `Hub tự phát hiện sau phát hành: bản deploy \`${watch.deploy_ref.slice(0, 12)}\` của dự án ${watch.project_id} (giao cùng ${requestCode(watch.request_id)}) có dấu hiệu lỗi với người dùng thật.`,
    '',
    '**Lý do (canary):**',
    ...evidence.reasons.map((reason) => `- ${reason}`),
  ];
  if (evidence.probe_failures.length > 0) {
    lines.push('', '**Probe thất bại:**', ...evidence.probe_failures.map((p) => `- ${p.url}: nhận ${p.status ?? p.error ?? 'không phản hồi'}, mong đợi ${p.expected}`));
  }
  if (evidence.sentry_issues.length > 0) {
    lines.push('', '**Sentry (lỗi mới kể từ bản phát hành):**', ...evidence.sentry_issues.map((i) => `- ${i.short_id || i.id}: ${i.title} (${i.events} sự kiện) ${i.link}`));
  }
  if (evidence.error_rate) {
    const r = evidence.error_rate;
    lines.push('', `**Tỉ lệ lỗi:** ${r.events} sự kiện, ${r.per_hour.toFixed(1)}/giờ so với mức nền ${r.baseline_per_hour.toFixed(1)}/giờ.`);
  }
  lines.push('', '**Kế hoạch rollback (hub chỉ quyết định và lập kế hoạch, KHÔNG tự chạy; phiên deploy hoặc iMac thực hiện):**');
  lines.push(plan.available ? `Quay về ${plan.to?.commit ?? ''}.` : plan.note, ...plan.steps.map((s) => `- ${s}`));
  lines.push('', 'Sau khi rollback hoặc sửa xong, gọi `confirm_rollback` (nếu đã rollback) rồi bàn giao yêu cầu này.');
  return clip(lines.join('\n'), 19_000);
}

/** The open incident this deploy already has (same origin key), so a retry or a second watch never files a second one. */
async function openIncident(env: Env, key: string): Promise<number | null> {
  const placeholders = TERMINAL_STATUSES.map(() => '?').join(', ');
  const row = await env.DB.prepare(
    `SELECT id FROM requests WHERE origin_key = ? AND origin = 'ai_upgrade' AND status NOT IN (${placeholders}) ORDER BY id LIMIT 1`,
  ).bind(key, ...TERMINAL_STATUSES).first<{ id: number }>();
  return row?.id ?? null;
}

/** Files (or finds) the incident request through the normal request-creation service; approved at once, urgent. */
export async function fileIncident(env: Env, watch: WatchFacts, plan: RollbackPlan, evidence: IncidentEvidence): Promise<{ id: number; reused: boolean }> {
  const key = `post_release:${watch.project_id}:${watch.deploy_ref}`;
  const existing = await openIncident(env, key);
  if (existing !== null) return { id: existing, reused: true };
  const pending: Promise<unknown>[] = [];
  const ctx: Ctx = { env, actor: POST_RELEASE_ACTOR, defer: (work) => { pending.push(work); } };
  const created = await createRequest(ctx, {
    project_id: watch.project_id, type: 'bug', severity: 'critical', priority: 'urgent',
    title: clip(`Sự cố sau phát hành ${watch.project_id}: ${evidence.reasons[0] ?? 'canary báo hồi quy'}`, 150),
    description: description(watch, plan, evidence),
  }, { origin: 'ai_upgrade', originKey: key, approveNow: true });
  for (const outcome of await Promise.allSettled(pending)) {
    if (outcome.status === 'rejected') {
      console.error(JSON.stringify({ event: 'post_release_incident_side_effect_failed', request: requestCode(created.id), error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason) }));
    }
  }
  return { id: created.id, reused: false };
}
