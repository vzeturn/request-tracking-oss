import type { Env } from '../env';
import { banditRoute } from './banditRouter';
import { elevatedProjects } from './projectRisk';
import { fableTiers, promoteToFable } from './fableRouting';

/**
 * Model routing for cloud work (RT-0670, ADR 0103). The cloud routine's own model is fixed per routine, so the hub
 * cannot pick it per fire; what it can pick is the model and effort of the subagents a session spawns. Every granted
 * request gets a route here: the cheapest model that is still right for its risk, judged from the request itself and
 * the pre-review (triage). The lead session runs Sonnet; it spawns Opus only where the route says so.
 *
 * Request text is partner-written: a keyword can only raise a route (more cost), never lower the triage's reading,
 * and the lead may raise a route once it has read the code, never lower it.
 */

import { downgradeRoute, projectAtCap } from './projectCostCap';
import { planModelRoute, recordModelDecision } from './modelRouter';
import { applyCostPolicy } from './aiCostPolicy';

export type WorkTier = 'light' | 'standard' | 'hard' | 'critical' | 'frontier';
export type WorkModel = 'haiku' | 'sonnet' | 'opus' | 'fable';
/** Models an account may be enabled for (ROUTINE_MODELS_<n>). Haiku is implied for every account. */
export const WORK_MODELS: readonly WorkModel[] = ['haiku', 'sonnet', 'opus', 'fable'];
export type WorkEffort = 'low' | 'medium' | 'high' | 'xhigh';

export interface WorkRoute {
  tier: WorkTier;
  /** Model of the implementer subagent (or of the lead when it does the work itself). */
  model: WorkModel;
  effort: WorkEffort;
  /** Model of the independent reviewer. */
  reviewer: WorkModel;
  /** Whether the lead may do it itself instead of spawning an implementer. */
  lead_may_do: boolean;
  reason: string;
}

/**
 * How many gates a request passes before delivery, by its tier (owner 2026-11-23): simple work has none, risky work has
 * all. `review_rounds` is the most independent review rounds (0 = no review, the lead checks it itself); `tests` whether
 * a delivery must carry a real test run and the shipped commit/PR; `evidence` whether it needs one proof per criterion.
 */
export interface Gate { review_rounds: number; tests: boolean; evidence: boolean }
export const GATES: Record<WorkTier, Gate> = {
  light: { review_rounds: 0, tests: false, evidence: false },
  standard: { review_rounds: 1, tests: true, evidence: false },
  hard: { review_rounds: 2, tests: true, evidence: true },
  critical: { review_rounds: 3, tests: true, evidence: true },
  frontier: { review_rounds: 3, tests: true, evidence: true },
};
/** A request without a recorded route is treated as standard. */
export const gateOfTier = (tier: string | null | undefined): Gate => GATES[(tier ?? '') as WorkTier] ?? GATES.standard;

export async function gateOf(env: Env, requestId: number): Promise<Gate> {
  const row = await env.DB.prepare('SELECT tier FROM work_routes WHERE request_id = ?').bind(requestId).first<{ tier: string }>();
  return gateOfTier(row?.tier);
}

export function gateText(g: Gate): string {
  if (g.review_rounds === 0) return 'Gate: none. No subagent, no independent review, no evidence file; the lead does it, checks it once on the running product and delivers with a verification naming the proof for each criterion, one line each.';
  return `Gate: ${g.review_rounds} independent review round${g.review_rounds > 1 ? 's' : ''} (a fail is fixed and reviewed again until it passes; the owner only after record_review answers park_for_owner)` +
    `${g.tests ? ', real test run and shipped commit/PR in the delivery' : ''}${g.evidence ? ', one evidence entry per criterion' : ' (no per-criterion evidence file needed)'}.`;
}

export interface RouteInput {
  title?: string | null;
  description?: string | null;
  type?: string | null;
  priority?: string | null;
  severity?: string | null;
  /** Latest pre-review reading, when there is one. */
  triage_tier?: string | null;
  compliance?: string | null;
  risks?: string | null;
  investigation?: boolean;
  /** Fable may be used: only for a route worked on the iMac (RT-1301); the cloud never passes it. */
  frontier_ok?: boolean;
}

/**
 * Strong money / security / customer-data terms only (RT-0779). Generic words such as token, auth, price, tiền or
 * bảo mật appear in most requests of a money product and said nothing about risk, so the pre-review decides those.
 */
const CRITICAL = new RegExp(
  '(?<![\\p{L}\\p{N}])(payment|refund|billing|wallet|crypto|encrypt|credential|password|rbac|rls|pii|gdpr|delete customer|purge' +
  '|thanh toán|hoàn tiền|ví (điện tử|tiền)|mã hoá|mã hóa|mật khẩu|phân quyền|dữ liệu khách|dữ liệu cá nhân|xoá dữ liệu|xóa dữ liệu)(?![\\p{L}\\p{N}])', 'iu');
/** Real blast radius: schema or data moves, architecture, parallel writers. Words like sync or contract are not enough. */
const HARD = /\b(migration|schema|architecture|concurren\w*|race condition)\b|kiến trúc|di chuyển dữ liệu|nhiều hệ thống/i;
/** Text, docs and configuration that need no design: Sonnet at low effort, done by the lead itself. */
const LIGHT = /\b(typo|copy|wording|docs?|readme|changelog|rename|label|translation|config)\b|chính tả|câu chữ|tài liệu|đổi tên|nhãn|bản dịch|cấu hình/i;

/** Legal and money terms beyond CRITICAL that only ever lock the floor (never change a route): the bandit may not lower these. */
const LEGAL = new RegExp(
  '(?<![\\p{L}\\p{N}])(legal|lawsuit|license|licence|contract|tax|invoice|pháp lý|pháp luật|hợp đồng|giấy phép|thuế|hoá đơn|hóa đơn)(?![\\p{L}\\p{N}])', 'iu');

/** Wider security and money words that, like LEGAL, only ever lock the floor: generic words that CRITICAL leaves to the pre-review. */
const SENSITIVE = new RegExp(
  '(?<![\\p{L}\\p{N}])(security|auth|authentication|authorization|token|password|permission|xss|injection|bảo mật|tiền|giá(?! trị)|thanh toán|hóa đơn|hoá đơn|lương)(?![\\p{L}\\p{N}])', 'iu');

/**
 * Wide net for the floor only, run on the title (the description is boilerplate-heavy): identity and sessions, secrets, money flows,
 * customer data and consent. Matched on text folded to lowercase ASCII (so Vietnamese with and without diacritics both hit), at a
 * word start with any ending (a word fragment: `login` also catches `logins`); short or ambiguous terms (sso, fee, role, phi, vi) must be whole words. In doubt, lock: a false lock only costs savings.
 */
const FLOOR_FRAGMENTS = new RegExp(
  '(?<![a-z0-9])(login|logon|logout|log in|sign in|signin|sign-in|signup|sign up|oauth|openid|bearer|session|cookie|secret|api key|apikey|api-key|private key|certificate|' +
  'passw|credential|permission|privilege|access control|vulnerab|exploit|sanitiz|authent|authoriz|' +
  'discount|coupon|voucher|promo|checkout|pricing|price|payroll|salary|wage|commission|payout|withdraw|deposit|balance|ledger|accounting|revenue|' +
  'subscription|billing|invoice|refund|charge|tariff|' +
  'customer|email|e-mail|phone|personal|privacy|consent|gdpr|' +
  'dang nhap|dang xuat|dang ky|mat khau|xac thuc|xac minh|phien lam viec|bi mat|khoa api|giam gia|khuyen mai|thanh toan|don gia|bang gia|' +
  'so du|vi dien tu|vi tien|nap tien|rut tien|doanh thu|cong no|ke toan|tai khoan|khach hang|thong tin ca nhan|quyen rieng tu|so dien thoai|' +
  'hoa don|bao mat|phan quyen|ma hoa|' +
  'currency|bank|transfer|money|stripe|webhook|signature|admin|loyalty|delete user|delete account|delete customer|terms of|' +
  'chiet khau|diem thuong|ngan hang|chuyen khoan|(?:xuat|xoa|du lieu|thong tin|danh sach)[a-z ]{0,12}nguoi dung)|(?<![a-z0-9])(sso|saml|2fa|mfa|otp|jwt|csrf|cors|ssn|role|roles|cart|fee|fees|vat|cve|card|cards)(?![a-z0-9])');
/** Short Vietnamese money words that are also parts of other words once the diacritics are gone (tiến, lượng, luồng, thuê, vì, cuộc): whole words, with their diacritics. */
const SHORT_VI = new RegExp('(?<![\\p{L}\\p{N}])(phí|tiền|giá(?! trị)|lương|thuế|ví|cước)(?![\\p{L}\\p{N}])', 'u');
/** The same words typed without diacritics: only meaningful when the whole title is typed that way. */
const SHORT_VI_PLAIN = /(?<![a-z0-9])(phi|tien|gia(?! tri)|luong|thue|vi|cuoc)(?![a-z0-9])/;

const foldAscii = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd').toLowerCase();

/** Wide-net check of a title for the floor: fragments on the folded text, short Vietnamese words by their diacritic form (or plain, for a title typed without diacritics). */
function titleLocksFloor(title: string): boolean {
  const lower = title.normalize('NFC').toLowerCase();
  const folded = foldAscii(title);
  return FLOOR_FRAGMENTS.test(folded) || SHORT_VI.test(lower) || (lower === folded && SHORT_VI_PLAIN.test(folded));
}

/** Tiers whose rule route is a floor the bandit may only raise from. */
const FLOOR_TIERS: readonly WorkTier[] = ['hard', 'critical', 'frontier'];

/**
 * Whether the rule's model and effort are a hard floor for the bandit (RT-1045): a high tier, money/security/legal text
 * (title or description, the wider SENSITIVE words included), a compliance concern, any risk the pre-review wrote, a severe incident or bug, or a reviewer the rule already raised above its tier's.
 * Explicit positives only: anything not listed here is open to the bandit, so a new signal must be added here to protect it.
 */
export function floorLocked(route: WorkRoute, input: RouteInput, elevated = false): boolean {
  const whole = `${input.title ?? ''}\n${input.description ?? ''}`;
  return elevated || FLOOR_TIERS.includes(route.tier) || CRITICAL.test(whole) || LEGAL.test(whole) || SENSITIVE.test(whole) || titleLocksFloor(input.title ?? '')
    || (input.risks ?? '').trim() !== ''
    || Boolean(input.compliance && input.compliance !== 'ok') || input.investigation === true
    || ((input.type === 'incident' || input.type === 'bug') && (input.severity === 'critical' || input.severity === 'blocker'))
    || route.reviewer !== ROUTES[route.tier].reviewer;
}

/** Module a request touches: top two folders of the first path of its declared scope ('' when it declared none). */
export const scopeModule = (paths: readonly string[]): string => (paths[0] ?? '').replace(/^\.?\//, '').split('/').slice(0, 2).join('/');

const ROUTES: Record<WorkTier, Omit<WorkRoute, 'reason'>> = {
  light: { tier: 'light', model: 'sonnet', effort: 'low', reviewer: 'sonnet', lead_may_do: true },
  standard: { tier: 'standard', model: 'sonnet', effort: 'medium', reviewer: 'sonnet', lead_may_do: true },
  hard: { tier: 'hard', model: 'sonnet', effort: 'high', reviewer: 'opus', lead_may_do: true },
  critical: { tier: 'critical', model: 'opus', effort: 'high', reviewer: 'opus', lead_may_do: false },
  // Money/security work the pre-review called hard AND that is an outage or a compliance concern: the strongest model builds and reviews.
  frontier: { tier: 'frontier', model: 'fable', effort: 'high', reviewer: 'fable', lead_may_do: false },
};

const route = (tier: WorkTier, reason: string): WorkRoute => ({ ...ROUTES[tier], reason });

/**
 * The route of one request. Pure: the table in ADR 0103 as tightened by RT-0779. The pre-review is the main evidence;
 * a keyword can only raise a route, and only a strong one. Cost order: Sonnet does the work and Opus reviews when the
 * text is sensitive but the pre-review read it as plain; Opus/xhigh is kept for money or security the pre-review also
 * called hard (or never read).
 */
export function routeWork(input: RouteInput): WorkRoute {
  const read = input.triage_tier === 'simple' || input.triage_tier === 'standard';
  // The title says what the work is; the description is full of boilerplate (data, privacy, payment notes). A strong
  // term in the title with no pre-review is critical; in the description only (or with a plain pre-review) Sonnet builds
  // and Opus reviews. The pre-review reads the description itself.
  const whole = `${input.title ?? ''}\n${input.description ?? ''}`;
  const inTitle = CRITICAL.exec(input.title ?? '')?.[0];
  const inText = inTitle ?? CRITICAL.exec(whole)?.[0];
  const severe = (input.type === 'incident' || input.type === 'bug') && (input.severity === 'critical' || input.severity === 'blocker');
  if (inTitle && input.triage_tier === 'hard' && input.frontier_ok && (severe || (input.compliance && input.compliance !== 'ok'))) {
    return route('frontier', `money/security ("${inTitle.trim()}") in an outage or with a compliance concern`);
  }
  if (inTitle && input.triage_tier === 'hard') return route('critical', `touches money/security/customer data ("${inTitle.trim()}")`);
  if (inTitle && input.triage_tier !== 'hard' || inText && !input.triage_tier) {
    const hit = (inTitle ?? inText ?? '').trim();
    return { ...ROUTES.standard, reviewer: 'opus', reason: `sensitive text ("${hit}") without a hard reading: Sonnet builds, Opus reviews` };
  }
  if (severe || input.compliance && input.compliance !== 'ok' || input.investigation
    || input.triage_tier === 'hard' || (input.priority === 'urgent' && !read)) {
    return route('hard', hardReason(input));
  }
  const wide = HARD.exec(read ? input.title ?? '' : whole)?.[0];
  if (wide) return route('hard', `wide scope ("${wide.trim()}")`);
  if (input.triage_tier === 'simple' && LIGHT.test(whole)) return route('light', 'triage simple; wording/docs/config only');
  if (!input.triage_tier && LIGHT.test(whole) && input.type !== 'bug') return route('light', 'wording/docs/config only');
  return route('standard', input.triage_tier ? `triage ${input.triage_tier}` : 'no triage: default');
}

function hardReason(input: RouteInput): string {
  if (input.triage_tier === 'hard') return 'triage hard';
  if (input.priority === 'urgent') return 'urgent, no triage';
  if (input.compliance && input.compliance !== 'ok') return `compliance ${input.compliance}`;
  if (input.investigation) return 'under investigation';
  return `${input.type} ${input.severity}`;
}

export interface RouteRow {
  id: number; project_id: string; title: string; description: string; type: string; priority: string; severity: string | null;
  t_tier: string | null; t_compliance: string | null; t_risks: string | null; inv: number | null;
}
const ROUTE_SELECT = `SELECT r.id, r.project_id, r.title, r.description, r.type, r.priority, r.severity,
  (SELECT tier FROM triage WHERE request_id = r.id AND state = 'ok' ORDER BY id DESC LIMIT 1) AS t_tier,
  (SELECT compliance FROM triage WHERE request_id = r.id AND state = 'ok' ORDER BY id DESC LIMIT 1) AS t_compliance,
  (SELECT risks FROM triage WHERE request_id = r.id AND state = 'ok' ORDER BY id DESC LIMIT 1) AS t_risks,
  (SELECT 1 FROM investigations WHERE request_id = r.id LIMIT 1) AS inv FROM requests r`;
/** RT-1046: a project at the elevated quality risk level is always reviewed by Opus (or a stronger reviewer already picked). */
export function withRiskReviewer(route: WorkRoute, elevated: boolean): WorkRoute {
  if (!elevated || route.reviewer === 'opus' || route.reviewer === 'fable') return route;
  return { ...route, reviewer: 'opus', reason: `${route.reason}; project at elevated quality risk (RT-1046): Opus reviews` };
}
const routeInputOf = (row: RouteRow, frontier_ok: boolean): RouteInput => ({
  title: row.title, description: row.description, type: row.type, priority: row.priority, severity: row.severity,
  triage_tier: row.t_tier || null, compliance: row.t_compliance || null, risks: row.t_risks || null,
  investigation: Boolean(row.inv), frontier_ok,
});
const routeOfRow = (row: RouteRow, frontier_ok: boolean, fable: readonly WorkTier[] = []): WorkRoute =>
  promoteToFable(routeWork(routeInputOf(row, frontier_ok)), fable, frontier_ok);

/** What the model router (RT-1526) reads with each request: its row, the cloud rule route and whether its floor is locked. */
export interface RuleReading { row: RouteRow; input: RouteInput; rule: WorkRoute; locked: boolean }
export async function ruleReadings(env: Env, ids: number[]): Promise<RuleReading[]> {
  const rows = await routeRows(env, ids);
  if (rows.length === 0) return [];
  const elevated = await elevatedProjects(env);
  return rows.map((row) => {
    const risk = elevated.has(row.project_id);
    const rule = withRiskReviewer(routeOfRow(row, false), risk);
    const input = routeInputOf(row, false);
    return { row, input, rule, locked: floorLocked(rule, input, risk) };
  });
}

async function routeRows(env: Env, ids: number[]): Promise<RouteRow[]> {
  if (ids.length === 0) return [];
  const { results } = await env.DB.prepare(`${ROUTE_SELECT} WHERE r.id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all<RouteRow>();
  return results;
}

/**
 * The cloud routes of several requests in one query (dispatch uses it to leave work to the accounts that may take it).
 * Never Fable: Fable runs on the iMac only (RT-1301), so a cloud route stops at Opus.
 */
export async function routesOf(env: Env, ids: number[]): Promise<Map<number, WorkRoute>> {
  const out = new Map<number, WorkRoute>();
  const rows = await routeRows(env, ids);
  if (rows.length === 0) return out;
  const elevated = await elevatedProjects(env);
  for (const row of rows) out.set(row.id, withRiskReviewer(routeOfRow(row, false), elevated.has(row.project_id)));
  return out;
}

/** Of these requests, the ones whose route must use Fable (critical by route.fable_tiers, or frontier by rule): the iMac works them (RT-1301). */
export async function fableRouteIds(env: Env, ids: number[], now = Date.now()): Promise<number[]> {
  const rows = await routeRows(env, ids);
  if (rows.length === 0) return [];
  const tiers = await fableTiers(env, now);
  return rows.filter((row) => routeModels(routeOfRow(row, true, tiers)).includes('fable')).map((row) => row.id);
}

/** Models a route needs: whoever builds it and whoever reviews it. */
export const routeModels = (r: Pick<WorkRoute, 'model' | 'reviewer'>): WorkModel[] => [...new Set([r.model, r.reviewer])];

/**
 * An account takes a request only when it is enabled for every model the route needs (haiku is always enabled): a
 * Sonnet-only account never does Opus work, and a Fable-only account takes nothing but Fable work. `null` = any.
 */
export function accountTakes(models: readonly string[] | null | undefined, r: Pick<WorkRoute, 'model' | 'reviewer'>): boolean {
  if (!models) return true;
  return routeModels(r).every((m) => m === 'haiku' || models.includes(m));
}

/** Routes a granted request from its row and latest triage, applies the bandit on top of the rule route (RT-1045), and records the route for the metrics. */
export async function routeAndRecord(env: Env, request: Record<string, unknown>, now: number): Promise<WorkRoute> {
  const id = Number(request.id);
  const row = await env.DB.prepare(`${ROUTE_SELECT} WHERE r.id = ?`).bind(id).first<RouteRow>();
  let chosen: WorkRoute;
  if (row) {
    const elevated = (await elevatedProjects(env)).has(row.project_id);
    // Only cloud dispatch records a route, and the cloud never runs Fable (RT-1301): work that must use it went to the iMac first.
    const rule = withRiskReviewer(routeOfRow(row, false), elevated);
    const input = routeInputOf(row, false);
    const ruleLocked = floorLocked(rule, input, elevated);
    // RT-1526 (ADR 0164): the model router's plan (null when off). Shadow only records it next to the route used; on makes
    // its recommendation the bandit's base, and a risky one locks the floor (opus/xhigh is never downgraded).
    const plan = await planModelRoute(env, { request_id: id, rule, locked: ruleLocked, input }, now);
    const applied = plan?.mode === 'on';
    const locked = ruleLocked || (applied && plan.rec.risky);
    chosen = await banditRoute(env, {
      base: applied ? plan.route : rule, request_id: id, project_id: row.project_id, req_type: row.type, pre_tier: row.t_tier ?? '',
      module: await moduleOfRequest(env, id), task_class: plan?.suggestion?.task_class ?? '', account: str(request.claim_account) ?? '', locked,
    }, now);
    // RT-1176: a project at its soft AI cost cap gets one model tier less on new work, unless the floor is locked.
    if (!locked && await projectAtCap(env, row.project_id, now)) chosen = downgradeRoute(chosen);
    // RT-1532: open-floor Opus to Sonnet/high, more effort for often-reopened classes; a risky reading locks the floor even in shadow.
    chosen = await applyCostPolicy(env, {
      request_id: id, type: row.type, task_class: plan?.suggestion?.task_class ?? '', locked: locked || plan?.rec.risky === true, route: chosen,
    }, now);
    if (plan) await recordModelDecision(env, id, plan, chosen, now);
  } else {
    chosen = routeWork({
      title: str(request.title), description: str(request.description), type: str(request.type),
      priority: str(request.priority), severity: str(request.severity),
    });
  }
  await env.DB.prepare(
    `INSERT INTO work_routes (request_id, tier, model, effort, reviewer, reason, routed_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (request_id) DO UPDATE SET tier = excluded.tier, model = excluded.model, effort = excluded.effort,
       reviewer = excluded.reviewer, reason = excluded.reason, routed_at = excluded.routed_at`,
  ).bind(id, chosen.tier, chosen.model, chosen.effort, chosen.reviewer, chosen.reason, new Date(now).toISOString()).run();
  return chosen;
}

async function moduleOfRequest(env: Env, requestId: number): Promise<string> {
  const scope = await env.DB.prepare('SELECT paths FROM work_scopes WHERE request_id = ?').bind(requestId).first<{ paths: string }>();
  if (!scope) return '';
  try {
    const paths = JSON.parse(scope.paths) as unknown;
    return Array.isArray(paths) ? scopeModule(paths.filter((p): p is string => typeof p === 'string')) : '';
  } catch (error) {
    console.warn(JSON.stringify({ event: 'bandit_scope_unreadable', request_id: requestId, error: String(error) }));
    return '';
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** The routing section of a request's brief. English on purpose: instructions to Claude cost fewer tokens in English. */
export function routeText(r: WorkRoute): string {
  const who = r.lead_may_do
    ? `the Sonnet lead may do it itself; if it spawns an implementer, use model "${r.model}", effort "${r.effort}"`
    : `spawn the implementer with Agent model "${r.model}", effort "${r.effort}"; the Sonnet lead writes no code for it`;
  return `Model route (RT-0670): tier ${r.tier}, ${r.reason}. ${who}; reviewer model "${r.reviewer}". ` +
    `${gateText(gateOfTier(r.tier))} ` +
    'Raise the tier if the code shows more risk (say why in log_work); never lower it. ' +
    `On record_review pass reviewer = "${r.reviewer}" and implementer_model = the model that really wrote the code.`;
}

export interface RouteStatRow {
  tier: string; model: string; delivered: number; reviewed: number; first_round: number; avg_minutes: number | null;
}

/** Outcome by route over the last `days`: delivered, passed at the first review round, minutes of cloud work. */
export async function routeStats(env: Env, days: number, now = Date.now()): Promise<RouteStatRow[]> {
  const since = new Date(now - days * 86_400_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT w.tier, COALESCE(NULLIF(w.used_model, ''), w.model) AS model,
       SUM(CASE WHEN r.status IN ('delivered', 'done') THEN 1 ELSE 0 END) AS delivered,
       SUM(CASE WHEN rv.rounds IS NOT NULL THEN 1 ELSE 0 END) AS reviewed,
       SUM(CASE WHEN rv.verdict = 'pass' AND rv.rounds = 1 THEN 1 ELSE 0 END) AS first_round,
       AVG(e.minutes) AS avg_minutes
     FROM work_routes w
     JOIN requests r ON r.id = w.request_id
     LEFT JOIN (SELECT request_id, verdict, rounds FROM request_reviews x
                WHERE x.id = (SELECT MAX(id) FROM request_reviews y WHERE y.request_id = x.request_id)) rv ON rv.request_id = w.request_id
     LEFT JOIN (SELECT request_id, SUM(minutes) AS minutes FROM cloud_effort GROUP BY request_id) e ON e.request_id = w.request_id
     WHERE w.routed_at >= ?
     GROUP BY w.tier, model ORDER BY w.tier, model`,
  ).bind(since).all<RouteStatRow>();
  return results.map((row) => ({ ...row, avg_minutes: row.avg_minutes === null ? null : Math.round(row.avg_minutes) }));
}

/** Records the model a session actually used for a request (record_review's implementer_model). */
export async function noteUsedModel(env: Env, requestId: number, model: string): Promise<void> {
  const used = model.trim().slice(0, 40);
  if (!used) return;
  await env.DB.prepare('UPDATE work_routes SET used_model = ? WHERE request_id = ?').bind(used, requestId).run();
}
