import { untrusted, UNTRUSTED_RULE } from '../ai/untrusted';
import { forbidden, invalid, type Env } from '../env';
import { requestCode } from '../shared';
import { projectSignals } from './cloudQuality';
import { refreshProjectRisk, riskCaps } from './projectRisk';
import { candidates, dispatcherCtx, grant, idleReason, type Candidate, type Granted } from './cloudDispatch';
import type { Ctx } from './context';
import { DEFAULT_TUNING, loadTuning } from './dispatchTuning';
import type { LaneFilter } from './accountLanes';
import { overlapOf } from './workScopes';
import { namedFirst, takeWakeNamed } from './wakeNamed';
import { gateOf, gateOfTier, gateText, noteUsedModel } from './workRouting';

/**
 * Lead sessions (RT-0362, ADR 0061). Instead of one cloud session per request, the dispatcher hands one session a
 * batch: up to BATCH_SIZE requests of one project that do not conflict (none waits on another, their last declared
 * file scopes do not overlap). The session plans, gives each request to an implementer subagent in its own worktree,
 * has an independent reviewer check it against the acceptance criteria, records each review round here, and delivers a
 * request only once its review passed.
 *
 * The hub keeps control per request: every request in a batch has its own claim, pass and lease, exactly as a single
 * dispatch; a call on any of them keeps the whole batch (the session is alive), silence releases them all (the
 * self-check's batch_stuck), and a request the live session never touches goes back to the queue (batch_item_idle).
 */

/** One session works one request (owner 2026-11-23): a long batch kept every request waiting and a limit hit stranded them all. */
export const BATCH_SIZE = 1;
export interface BatchItem extends Granted { title: string }
export type BatchResult =
  | { state: 'idle'; reason: string }
  | { state: 'batch'; batch_id: number; project: string; project_id: string; github: string; lead_brief: string; items: BatchItem[]; lean?: boolean };

interface Scope { request_id: number; paths: string }

async function scopesOf(env: Env, ids: number[]): Promise<Map<number, string[]>> {
  if (ids.length === 0) return new Map();
  const { results } = await env.DB.prepare(`SELECT request_id, paths FROM work_scopes WHERE request_id IN (${ids.map(() => '?').join(',')})`)
    .bind(...ids).all<Scope>();
  return new Map(results.map((s) => [s.request_id, JSON.parse(s.paths) as string[]]));
}

/** Top-level folder (or file) of a declared path: the module a request touches. */
const moduleOf = (path: string): string => path.replace(/^\.?\//, '').split('/').slice(0, 2).join('/');

/** Estimated effort of a request in minutes: its own estimate, else the tuning's default. */
export const effortMinutes = (c: Candidate, fallback: number): number =>
  typeof c.estimate_hours === 'number' && c.estimate_hours > 0 ? Math.round(c.estimate_hours * 60) : fallback;

/**
 * Batch by shared context (RT-1047, M3): `pool` arrives in dispatch order. The first request leads; the others join in
 * the order of what they share with the picked ones (same toolchain, then same module by declared scope), so a session
 * reuses what it loaded, and only while the batch's summed estimated effort stays within `budgetMinutes`. The no-conflict
 * rule (conflicts) still applies; a request too big for the budget alone still leads a batch of its own.
 */
export function pickByContext(
  pool: Candidate[], scopes: Map<number, string[]>, limit: number, budgetMinutes: number, defaultEffort: number,
  already: Candidate[] = [],
): Candidate[] {
  const picked: Candidate[] = [...already];
  let spent = already.reduce((s, c) => s + effortMinutes(c, defaultEffort), 0);
  const rest = [...pool];
  while (picked.length < already.length + limit && rest.length > 0) {
    const modules = new Set(picked.flatMap((p) => (scopes.get(p.id) ?? []).map(moduleOf)));
    const shared = (c: Candidate): number => (picked.some((p) => p.toolchain !== '' && p.toolchain === c.toolchain) ? 1 : 0)
      + (modules.size > 0 && (scopes.get(c.id) ?? []).some((path) => modules.has(moduleOf(path))) ? 2 : 0);
    const order = picked.length === 0 ? rest.map((_, i) => i)
      : rest.map((_, i) => i).sort((a, b) => shared(rest[b]!) - shared(rest[a]!) || a - b);
    const at = order.find((i) => {
      const c = rest[i]!;
      if (conflicts(c, picked, scopes)) return false;
      return picked.length === 0 || spent + effortMinutes(c, defaultEffort) <= budgetMinutes;
    });
    if (at === undefined) break;
    const [next] = rest.splice(at, 1);
    picked.push(next!);
    spent += effortMinutes(next!, defaultEffort);
  }
  return picked.slice(already.length);
}

/** Whether `next` may join the requests already picked: no wait between them, no overlap of their last declared scopes. */
export function conflicts(next: Candidate, picked: Candidate[], scopes: Map<number, string[]>): boolean {
  const mine = scopes.get(next.id) ?? [];
  return picked.some((other) => next.waiting_blocked_by === other.id || other.waiting_blocked_by === next.id
    || overlapOf(mine, scopes.get(other.id) ?? []).length > 0);
}

/**
 * A batch for a lead session: of `projectId` when given, else of the project of the most urgent waiting request.
 * `account` is the Claude account of the dispatching bearer (RT-0605): its session may later attribute its AI to these
 * requests (cloudAiUsage), and only to requests handed to that account.
 */
export async function dispatchBatch(
  env: Env, defer: Ctx['defer'], now = Date.now(), projectId?: string, size = BATCH_SIZE, lane: LaneFilter = null,
  account = '',
): Promise<BatchResult> {
  const ctx = dispatcherCtx(env, defer);
  if (projectId) await refreshProjectRisk(env, now, projectId); // before candidates() so routes see the fresh level
  const all = await candidates(env, now, projectId, lane, account);
  const project = projectId ?? all[0]?.project_id;
  // RT-1046: refresh the project's quality risk level; an elevated project gets a smaller batch.
  if (project && project !== projectId) await refreshProjectRisk(env, now, project);
  const caps = project ? await riskCaps(env, project) : null;
  const limit = Math.max(1, Math.min(BATCH_SIZE, Math.floor(size), caps?.batch_size ?? BATCH_SIZE));
  const pool = all.filter((c) => c.project_id === project);
  const scopes = await scopesOf(env, pool.map((c) => c.id));
  const tuning = await loadTuning(env);
  const picked: Candidate[] = [];
  const items: BatchItem[] = [];
  // RT-1546: the batch starts with the request the account's fire text named, while it is still free.
  let rest = project ? namedFirst(pool, await takeWakeNamed(env, account, project, pool.map((c) => c.id), now)) : pool;
  while (items.length < limit && rest.length > 0) {
    // RT-1047: pickByContext orders by shared context within the effort budget; a grant that fails is dropped and the rest re-picked.
    const next = pickByContext(rest, scopes, 1, tuning.batch_effort_minutes, tuning.batch_default_effort_minutes, picked);
    if (next.length === 0) break;
    const candidate = next[0]!;
    rest = rest.filter((c) => c.id !== candidate.id);
    const granted = await grant(ctx, candidate, now, 'lead', account);
    if (!granted) continue;
    picked.push(candidate);
    items.push({ ...granted, title: candidate.title });
  }
  if (items.length === 0) return { state: 'idle', reason: idleReason(projectId) };
  const at = new Date(now).toISOString();
  const batch = await env.DB.prepare('INSERT INTO dispatch_batches (project_id, created_at, account) VALUES (?, ?, ?) RETURNING id')
    .bind(project, at, account).first<{ id: number }>();
  const batchId = Number(batch?.id);
  await env.DB.batch(picked.map((c) => env.DB.prepare('INSERT INTO batch_items (batch_id, request_id) VALUES (?, ?)').bind(batchId, c.id)));
  const first = picked[0]!;
  console.info(JSON.stringify({ event: 'lead_dispatch', batch: batchId, project, requests: items.map((i) => i.code) }));
  return {
    state: 'batch', batch_id: batchId, project: first.project_name, project_id: first.project_id, github: first.github,
    // RT-0858: lean account: compact lead brief, the item brief carries the rest.
    lead_brief: items.every((i) => i.lean)
      ? leadBriefLean(first.project_name, items, await projectSignals(env, first.project_id, now))
      : leadBrief(first.project_name, items, await projectSignals(env, first.project_id, now), (await loadTuning(env)).batch_silent_minutes),
    items, ...(items.every((i) => i.lean) ? { lean: true } : {}),
  };
}

/** Takes a request out of its active batch (it goes back to the queue on its own claim and lease). */
export async function leaveBatch(env: Env, requestId: number, now: number): Promise<void> {
  await env.DB.prepare('UPDATE batch_items SET active = 0, released_at = ? WHERE request_id = ? AND active = 1')
    .bind(new Date(now).toISOString(), requestId).run();
}

export function leadBrief(projectName: string, items: BatchItem[], signals = '', silentMinutes = DEFAULT_TUNING.batch_silent_minutes): string {
  // RT-0503: titles are partner text, framed as data.
  const list = `${untrusted('request_titles', items.map((i) => `- ${i.code}: ${i.title}`).join('\n'))}\n${UNTRUSTED_RULE}`;
  // RT-0670: the hub's model route per request (from hub data, not partner text).
  const routes = items.map((i) => `- ${i.code}: tier ${i.route.tier}, implementer ${i.route.model}/${i.route.effort}, reviewer ${i.route.reviewer}` +
    `${i.route.lead_may_do ? ', lead may do it' : ', subagent required'}; ${gateText(gateOfTier(i.route.tier))}`).join('\n');
  return `Lead session (RT-0362) for project ${projectName}: batch of ${items.length} non-conflicting requests.\n${list}\n\n` +
    (signals ? `${signals}\n\n` : '') +
    `Model routing (RT-0670, ADR 0103): this lead runs Sonnet to save cost; the hub picked model/effort per request:\n${routes}\n` +
    'Always pass the request\'s model and effort when spawning a subagent (Agent model/effort); never let it inherit the lead\'s model. ' +
    'Tier hard/critical: the lead writes no code itself, an opus implementer does. Raise a tier if the code shows more risk (say why in log_work), never lower it.\n\n' +
    'Each request has its own brief and pass in items[]; when calling the hub about a request use that request\'s own pass. ' +
    'Call the hub with any pass of the batch at least every 20 minutes: one call holds the whole batch; ' +
    `after ${silentMinutes} silent minutes (dispatch_tuning.batch_silent_minutes) the whole batch returns to the queue.\n` +
    'Mandatory process:\n' +
    '1. Plan: get_request each request, read handoff_note, get_project_knowledge once for the batch (lessons, money/data modules), split into tasks (add_task), declare_scope per request before its first edit. ' +
    'conflict=true: drop that request from the plan (it comes back by itself later). Order: hand big work to implementers running in parallel first, then the lead does small work itself while they run.\n' +
    '2. Assign by route: a "lead may do it" request that is small (few files, docs, config, clear-cut fix) is done by the lead itself, no implementer; every other request (or slice) goes to one implementer subagent (model/effort per route) in its own git worktree (branch cloud/<code>), brief written to a file: ' +
    'goal, acceptance criteria, declared file scope, check commands. Implementers never deliver or merge. At most 3 subagents at once. ' +
    'Bugs: write a reproducing test, see it fail, then fix it to green.\n' +
    '3. Review by gate (owner 2026-11-23): the gate line of each request in the routing list above rules steps 3-4. Gate none: skip review and the evidence file; the lead checks once and delivers with one proof line per criterion in verification. Otherwise: a different reviewer subagent (task-reviewer, not the code\'s author) reads diff + brief, reruns the check commands itself (never trusts the implementer\'s report), scores each criterion with evidence; ' +
    'reviewer model per route (opus for hard/critical, sonnet for light/standard, one pass; several small requests may share one review pass). ' +
    'After each round call record_review with that request\'s pass (verdict pass/fail, rounds = round count, reviewer = model, implementer_model = the model that really wrote the code, findings). ' +
    'Not passed: implementer fixes, review again; keep going (a fail is yours to fix, not the owner\'s) until it passes, and only when record_review answers park_for_owner (after twice the failed rounds; an escalate answer means change approach, not ask the owner): save_handoff + set_waiting owner stating the blocker.\n' +
    '4. Handover: only when the last review round passed, merge/deploy per repo rules, verify on the running product, then deliver with verification, ' +
    'tests (command + passed/failed counts from a real run, 0 failures; no-code work: command "n/a: <reason>") and the commit or PR in solution/result, ' +
    'plus evidence one entry per criterion (call results, log lines, a refused and an allowed attempt for permission criteria); no evidence for a criterion means do not deliver yet (RT-0557). ' +
    'Before every deliver, at any gate (Gate none: the proof lines go in verification, no evidence file), write "criterion -> proof" for each criterion and attach the exact proof it names (log line, test result, sample, backup, confirmation); a missing line means do not deliver (lesson missing-verification-evidence, RT-0891). ' +
    'The hub rejects deliver without a passed review or without that evidence; the "Project metrics" section above (if present) adjusts steps 2-3 by the project\'s real results.\n' +
    '5. A request that cannot be done (missing key, needs iMac, needs a decision): save_handoff + set_waiting as its brief says, then take the next request; missing access: request_imac_access (reruns by itself when granted). ' +
    '6. Accumulate knowledge: after delivering, if you learned something non-obvious (trap, right check command, tacit convention), add a short note to Gotchas in the repo CLAUDE.md within the same PR, ' +
    'and merge it into the project summary (get_project_knowledge then update_project_knowledge, keeping old content); never record what the code or git already shows.\n' +
    '7. Economy: no opus outside the route; targeted reads (rg -n, offset/limit), do not re-read files you just edited, test only what changed, run long commands (build, e2e, deploy) in the background and do other work; hand mechanical work to a cheap-model agent.\n' +
    'End of batch (every request delivered or set_waiting): run bash /tmp/rt-lead.sh (Bash timeout 600000) to wait for the project\'s next batch; ' +
    'an old session without this script: POST /mcp/dispatch {"mode":"batch","project_id":...,"wait":true}.';
}

/** Lead brief of a lean session (RT-0858): the route, gate and review protocol only; each item's brief has the rest. */
export function leadBriefLean(projectName: string, items: BatchItem[], signals = ''): string {
  const list = `${untrusted('request_titles', items.map((i) => `- ${i.code}: ${i.title}`).join('\n'))}\n${UNTRUSTED_RULE}`;
  const routes = items.map((i) => `- ${i.code}: tier ${i.route.tier}, implementer ${i.route.model}/${i.route.effort}, reviewer ${i.route.reviewer}` +
    `${i.route.lead_may_do ? ', lead may do it' : ', subagent required'}; ${gateText(gateOfTier(i.route.tier))}`).join('\n');
  return `Lean lead session (RT-0858) for ${projectName}: ${items.length} request(s).\n${list}\n` +
    (signals ? `${signals}\n` : '') +
    `Route (hub-picked; pass model/effort explicitly to any subagent, never lower a tier):\n${routes}\n` +
    'Work each item as its brief says, with its own pass. "Lead may do it" + small: do it yourself; otherwise one implementer subagent per request ' +
    '(own worktree, brief file: goal, criteria, file scope, check commands); tier hard/critical: the lead writes no code. ' +
    'Gate none: no review, check once, deliver with one proof line per criterion. Other gates: a different reviewer subagent reruns the checks and scores each criterion, then ' +
    'record_review (verdict, rounds, reviewer, implementer_model, findings); failed: fix and review again until it passes; ' +
    'only a park_for_owner answer means save_handoff + set_waiting owner. The hub refuses deliver without a passed review or evidence. ' +
    'Call the hub at least every 20 minutes. End: run bash /tmp/rt-lead.sh (Bash timeout 600000).';
}

export interface ReviewInput { verdict: string; rounds: number; reviewer: string; findings: string; implementer_model: string }

/** Records one review round of a request (by its cloud pass, or by the owner). */
export async function recordReview(ctx: Ctx, requestId: number, raw: Partial<ReviewInput>, now = Date.now()): Promise<{ ok: true; verdict: string; rounds: number; escalate?: string; park_for_owner?: true }> {
  if (ctx.actor.kind !== 'agent' && ctx.actor.kind !== 'owner') throw forbidden();
  const verdict = String(raw.verdict ?? '');
  if (verdict !== 'pass' && verdict !== 'fail') throw invalid('verdict: "pass" or "fail".');
  const rounds = Number(raw.rounds);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) throw invalid('rounds: the review round, 1 to 20.');
  const reviewer = String(raw.reviewer ?? '').trim().slice(0, 80);
  const findings = String(raw.findings ?? '').trim().slice(0, 4000);
  if (verdict === 'fail' && !findings) throw invalid('findings: say what failed.');
  const at = new Date(now).toISOString();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare('INSERT INTO request_reviews (request_id, verdict, rounds, reviewer, findings, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(requestId, verdict, rounds, reviewer, findings, at),
    ctx.env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, 'agent', 'review', ?, ?)")
      .bind(requestId, ctx.actor.name, `Kiểm duyệt vòng ${rounds}: ${verdict === 'pass' ? 'đạt' : 'chưa đạt'}${reviewer ? ` (${reviewer})` : ''}`, at),
  ]);
  if (raw.implementer_model) await noteUsedModel(ctx.env, requestId, String(raw.implementer_model));
  const gate = (await gateOf(ctx.env, requestId)).review_rounds;
  // RT-0937: a failed review is the AI's to fix, round after round. RT-1048: reaching review_rounds_before_owner failed
  // rounds is not an owner question either: the AI changes approach first (stronger implementer, smaller slices, a
  // different reviewer). Only the double of that (more AI spend on one request, a new-money question) parks it.
  const max = gate > 0 ? Math.max(gate, (await loadTuning(ctx.env)).review_rounds_before_owner) : 0;
  const failed = verdict === 'fail' && max > 0;
  if (failed && rounds >= Math.min(20, max * 2)) return { ok: true, verdict, rounds, park_for_owner: true };
  if (failed && rounds >= max) return { ok: true, verdict, rounds, escalate: ESCALATE_REVIEW };
  return { ok: true, verdict, rounds };
}

/** The hub's own answer to repeated review failures (RT-1048): change the approach, do not ask the owner. */
export const ESCALATE_REVIEW = 'Review failed repeatedly: do not ask the owner. Change approach now: re-read the findings, cut the work into smaller slices, '
  + 'give the fix to an opus/high implementer and review with a fresh opus reviewer; record the decision in a comment.';

/** Why a request may not be delivered yet: in an active batch without a passing last review. '' when it may. */
export async function deliverBlock(env: Env, requestId: number): Promise<string> {
  if ((await gateOf(env, requestId)).review_rounds === 0) return ''; // light work has no review gate
  const row = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM batch_items WHERE request_id = ?1 AND active = 1) AS in_batch,
       (SELECT verdict FROM request_reviews WHERE request_id = ?1 ORDER BY id DESC LIMIT 1) AS last`,
  ).bind(requestId).first<{ in_batch: number; last: string | null }>();
  if (!row || row.in_batch === 0 || row.last === 'pass') return '';
  return `${requestCode(requestId)} thuộc lô của phiên trưởng nhóm: cần record_review đạt (verdict pass) trước khi deliver.`;
}

export interface ReviewStats {
  reviewed: number; passed: number; first_round: number; avg_rounds: number | null;
  by_project: Array<{ project_id: string; reviewed: number; passed: number; first_round: number; avg_rounds: number | null }>;
}

/** Review results over the last `days`: the last round of each reviewed request, overall and per project. */
export async function reviewStats(env: Env, days: number, now = Date.now()): Promise<ReviewStats> {
  const since = new Date(now - days * 86_400_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT r.project_id, rv.verdict, rv.rounds FROM request_reviews rv JOIN requests r ON r.id = rv.request_id
      WHERE rv.id IN (SELECT MAX(id) FROM request_reviews WHERE created_at >= ? GROUP BY request_id)`,
  ).bind(since).all<{ project_id: string; verdict: string; rounds: number }>();
  const sum = (rows: typeof results) => {
    const passed = rows.filter((r) => r.verdict === 'pass');
    return {
      reviewed: rows.length, passed: passed.length, first_round: passed.filter((r) => r.rounds === 1).length,
      avg_rounds: passed.length ? Math.round((passed.reduce((s, r) => s + r.rounds, 0) / passed.length) * 10) / 10 : null,
    };
  };
  const projects = [...new Set(results.map((r) => r.project_id))].sort();
  return { ...sum(results), by_project: projects.map((p) => ({ project_id: p, ...sum(results.filter((r) => r.project_id === p)) })) };
}
