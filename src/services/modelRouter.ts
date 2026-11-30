import { forbidden, invalid, type Env } from '../env';
import type { Ctx } from './context';
import { raiseOwnerAlert } from './ownerAlerts';
import { getSetting, setSetting } from './settings';
import type { RouteInput, WorkEffort, WorkModel, WorkRoute, WorkTier } from './workRouting';

/**
 * Model router (RT-1526, ADR 0164). A Haiku reading suggests the model and effort a request needs; a deterministic risk
 * floor decides how low it may go: risky work (money, auth, migration, data deletion, production operations) is
 * opus/xhigh whatever the reading says, a floor-locked route (ADR 0135) keeps the rule's model and effort, and only the
 * rest may go below the rule route. Setting `model_router` (default shadow) records the comparison without applying it
 * until the owner switches it on, which needs 50 compared requests first.
 */

export const SETTING_MODEL_ROUTER = 'model_router';
const READY_KEY = 'model_router.ready_at';
export const COMPARE_TARGET = 50;
export const LOW_CONFIDENCE = 0.6;
const ON_DAYS_DEFAULT = 30;
const DAYS_MAX = 90;
const DAY_MS = 86_400_000;

export type RouterMode = 'off' | 'shadow' | 'on';
export interface RouterSetting { mode: RouterMode; until: string | null; note: string }

const MODELS: readonly WorkModel[] = ['haiku', 'sonnet', 'opus', 'fable'];
const EFFORTS: readonly WorkEffort[] = ['low', 'medium', 'high', 'xhigh'];
const TIER_ORDER: readonly WorkTier[] = ['light', 'standard', 'hard', 'critical', 'frontier'];

/** Pure: the setting as stored; unset or unreadable is shadow, an expired switch is shadow again. */
export function parseRouterSetting(raw: string, now: number): RouterSetting {
  const fallback = (note: string): RouterSetting => ({ mode: 'shadow', until: null, note });
  if (!raw.trim()) return fallback('default');
  let value: { mode?: unknown; until?: unknown };
  try {
    value = JSON.parse(raw) as { mode?: unknown; until?: unknown };
  } catch (error) {
    console.warn(JSON.stringify({ event: 'model_router_setting_unreadable', error: String(error) }));
    return fallback('unreadable setting: default');
  }
  const mode = value.mode === 'off' || value.mode === 'shadow' || value.mode === 'on' ? value.mode : null;
  if (!mode) return fallback('unknown mode: default');
  const until = typeof value.until === 'string' && value.until ? value.until : null;
  if (mode !== 'shadow' && until && Date.parse(until) <= now) return fallback(`${mode} expired at ${until}`);
  return { mode, until, note: '' };
}

export async function routerSetting(env: Env, now: number): Promise<RouterSetting> {
  return parseRouterSetting(await getSetting(env, SETTING_MODEL_ROUTER), now);
}

/** Requests compared so far: a Haiku reading and a routing that recorded the recommendation next to the route used. */
export async function comparedCount(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(DISTINCT request_id) AS n FROM model_router_decisions WHERE suggested_model <> ''").first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export interface RouterStatus { mode: RouterMode; until: string | null; note: string; compared: number; target: number; ready_to_switch: boolean }

export async function routerStatus(env: Env, now: number): Promise<RouterStatus> {
  const [setting, compared] = await Promise.all([routerSetting(env, now), comparedCount(env)]);
  return { ...setting, compared, target: COMPARE_TARGET, ready_to_switch: compared >= COMPARE_TARGET };
}

/** Owner (or the iMac AI on the owner's word): off | shadow | on (on only after 50 compared requests), with an expiry for off/on. */
export async function setModelRouter(ctx: Ctx, args: { mode?: unknown; days?: unknown }, now = Date.now()): Promise<RouterStatus> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Chỉ chủ dự án (hoặc AI iMac theo lời chủ dự án) đổi được.');
  if (args.mode === undefined) return routerStatus(ctx.env, now);
  if (args.mode !== 'off' && args.mode !== 'shadow' && args.mode !== 'on') throw invalid('mode phải là off, shadow hoặc on.');
  const days = args.days === undefined ? ON_DAYS_DEFAULT : Number(args.days);
  if (!Number.isFinite(days) || days < 1 || days > DAYS_MAX) throw invalid(`days phải từ 1 đến ${DAYS_MAX}.`);
  const compared = await comparedCount(ctx.env);
  if (args.mode === 'on' && compared < COMPARE_TARGET) {
    throw invalid(`Chưa đủ ${COMPARE_TARGET} yêu cầu đã so sánh (mới ${compared}); bộ điều phối giữ chế độ shadow.`);
  }
  const until = args.mode === 'shadow' ? null : new Date(now + Math.floor(days) * DAY_MS).toISOString();
  await setSetting(ctx.env, SETTING_MODEL_ROUTER, JSON.stringify(until ? { mode: args.mode, until } : { mode: args.mode }), new Date(now).toISOString());
  console.warn(JSON.stringify({ event: 'model_router_set', mode: args.mode, until, by: ctx.actor.id, compared }));
  return routerStatus(ctx.env, now);
}

// ---- Risk floor (pure) ----

export interface RiskInput {
  title?: string | null; description?: string | null; type?: string | null; severity?: string | null;
  triage_tier?: string | null; compliance?: string | null; risks?: string | null;
  paths?: readonly string[]; rule_tier: WorkTier;
}
export interface Risk { risky: boolean; hits: string[] }

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd').toLowerCase();

/**
 * Matched on folded ASCII at a word start (any ending); short terms and Vietnamese phrases whose last syllable starts
 * other words are whole words. Request text can only raise the floor. RT-1624: money terms of the POS, hotel and spa
 * domains (cash, drawers, shifts, tips, surcharges, invoices, Z reports, pre-auth) and schema terms (new table/column).
 * Generic words stay out: "ca" alone, "tip" inside a word, a UI "drawer" or a CSS "float" never hit.
 */
const RISK_TERMS: ReadonlyArray<[string, RegExp]> = [
  ['money', new RegExp([
    '(?<![a-z0-9])(payment|refund|billing|wallet|payout|withdraw|deposit|checkout|stripe|ledger|invoice|voucher|cash|money|financ',
    '|pre-auth|preauth|pre auth|z report|z-report|shift close|close shift|closing shift|end of shift|shift report|opening float|cash float',
    '|thanh toan|hoan tien|vi dien tu|nap tien|rut tien|chuyen khoan|cong no)',
    '|(?<![a-z0-9])(tien mat|ket tien|quy tien|quy dau ca|tien dau ca|thu chi|phieu thu|phieu chi|phu thu|hoa don|bao cao z|chuyen tien',
    '|dong ca|giao ca|(?<!tat )ca lam|(?<!co )the tien|(?:cham|lien quan(?: den| toi)?) tien(?! do)|tip|till)(?![a-z0-9])',
  ].join(''))],
  ['auth', /(?<![a-z0-9])(login|log in|logout|sign in|signin|sign-in|oauth|openid|passw|credential|permission|privilege|authent|authoriz|api key|apikey|secret|private key|dang nhap|mat khau|xac thuc|phan quyen)|(?<![a-z0-9])(sso|saml|2fa|mfa|otp|jwt|rbac|rls)(?![a-z0-9])/],
  ['migration', /(?<![a-z0-9])(migration|migrate|schema|alter table|backfill|new table|new column|add column|create table|di chuyen du lieu|chuyen doi du lieu)|(?<![a-z0-9])(bang moi|cot moi|alter)(?![a-z0-9])/],
  ['data_deletion', /(?<![a-z0-9])(purge|drop table|truncate|wipe|delete (customer|user|account|data|all)|xoa (du lieu|khach hang|tai khoan|nguoi dung|toan bo|het))/],
  ['prod_ops', /(?<![a-z0-9])(production|rollback|roll back|failover|restore|hotfix|cutover|go-live|go live|moi truong that)|(?<![a-z0-9])(prod|dns)(?![a-z0-9])/],
];
const RISKY_PATH = /(^|\/)migrations?\/|auth|payment|billing|secret|wallet|refund|credential/i;

/** Pure: each risk label whose terms the text names, with the words matched. */
export function riskTerms(text: string | null | undefined): Array<[label: string, match: string]> {
  const folded = fold(text ?? '');
  const out: Array<[string, string]> = [];
  for (const [label, re] of RISK_TERMS) {
    const m = re.exec(folded);
    if (m) out.push([label, m[0].trim()]);
  }
  return out;
}

/**
 * Pure: whether the work is risky and why. The title and (RT-1624) the first 4000 characters of the description always
 * count; the pre-review's risks only when the pre-review called the work hard or never read it; declared scope paths,
 * a critical/frontier rule tier, a severe bug/incident and a compliance violation count too.
 */
export function riskOf(input: RiskInput): Risk {
  const hits: string[] = [];
  const scan = (where: string, text: string | null | undefined) => {
    for (const [label, match] of riskTerms(text)) hits.push(`${label}:${where}:${match}`);
  };
  scan('title', input.title);
  scan('description', (input.description ?? '').slice(0, 4_000));
  if (!input.triage_tier || input.triage_tier === 'hard') scan('risks', input.risks);
  for (const path of (input.paths ?? []).filter((p) => RISKY_PATH.test(p)).slice(0, 3)) hits.push(`path:${path}`);
  if (input.rule_tier === 'critical' || input.rule_tier === 'frontier') hits.push(`tier:${input.rule_tier}`);
  if ((input.type === 'bug' || input.type === 'incident') && (input.severity === 'critical' || input.severity === 'blocker')) hits.push(`severe:${input.type}`);
  if (input.compliance === 'violation') hits.push('compliance:violation');
  const unique = [...new Set(hits)].slice(0, 8);
  return { risky: unique.length > 0, hits: unique };
}

export interface ModelEffort { model: WorkModel; effort: WorkEffort }
const rankOf = <T>(order: readonly T[], v: T): number => order.indexOf(v);
const higher = <T>(order: readonly T[], a: T, b: T): T => (rankOf(order, a) >= rankOf(order, b) ? a : b);
/** Component by component, the higher of the two. */
export const atLeast = (a: ModelEffort, b: ModelEffort): ModelEffort => ({ model: higher(MODELS, a.model, b.model), effort: higher(EFFORTS, a.effort, b.effort) });

const OPEN_FLOOR: ModelEffort = { model: 'haiku', effort: 'low' };
const RISKY_FLOOR: ModelEffort = { model: 'opus', effort: 'xhigh' };

/** Pure: how low the route may go. Risky: opus/xhigh; floor-locked: the rule's own; otherwise open. */
export function floorOf(rule: WorkRoute, locked: boolean, risky: boolean): ModelEffort {
  let floor = OPEN_FLOOR;
  if (locked) floor = atLeast(floor, rule);
  if (risky) floor = atLeast(floor, RISKY_FLOOR);
  return floor;
}

export interface Suggestion {
  task_class: string; model: WorkModel; effort: WorkEffort; confidence: number; reason: string;
  /** RT-1624: the router's estimate of the hours one agent needs end to end, and the pull requests of at most 2 h it needs. */
  est_hours?: number | null; slices?: number | null;
}

/** The classes a reason's money or schema words may override; a stronger class (auth, infra, investigation) stays. */
const PLAIN_CLASSES: ReadonlySet<string> = new Set(['docs_config', 'ui', 'bugfix', 'feature']);

/**
 * Pure (RT-1624): the consistency guard. The router's own reason is scanned with the request terms: a money hit makes a
 * plain class 'money', a migration hit 'data_migration', and either one makes the work risky (hit 'reason:<label>').
 * RT-1600 and RT-1608 were 'feature', risky 0, while the reason said "chạm tiền".
 */
export function guardSuggestion(s: Suggestion | null): { suggestion: Suggestion | null; hits: string[] } {
  if (!s) return { suggestion: null, hits: [] };
  const labels = new Set(riskTerms(s.reason).map(([label]) => label).filter((l) => l === 'money' || l === 'migration'));
  if (labels.size === 0) return { suggestion: s, hits: [] };
  const hits = [...labels].map((l) => `reason:${l}`);
  if (!PLAIN_CLASSES.has(s.task_class)) return { suggestion: s, hits };
  return { suggestion: { ...s, task_class: labels.has('money') ? 'money' : 'data_migration' }, hits };
}

/** Pure: the risk with the guard's hits added (they come first, so the cap of 8 never drops them). */
export function withGuardHits(risk: Risk, hits: readonly string[]): Risk {
  if (hits.length === 0) return risk;
  return { risky: true, hits: [...new Set([...hits, ...risk.hits])].slice(0, 8) };
}
export interface Recommendation extends ModelEffort {
  floor: ModelEffort; risky: boolean; hits: string[]; escalated: boolean; clamped: boolean; reason: string;
}

/**
 * Pure: the recommendation. Haiku's pick; low confidence escalates one tier (the model, or the effort once at Opus);
 * Haiku never runs high effort (Sonnet does); then clamped to the floor. No reading: the rule route clamped to the floor.
 */
export function recommend(rule: WorkRoute, floor: ModelEffort, risk: Risk, s: Suggestion | null): Recommendation {
  if (!s) {
    const rec = atLeast({ model: rule.model, effort: rule.effort }, floor);
    return { ...rec, floor, risky: risk.risky, hits: risk.hits, escalated: false, clamped: rec.model !== rule.model || rec.effort !== rule.effort, reason: 'no Haiku reading: rule route' };
  }
  let pick: ModelEffort = { model: s.model, effort: s.effort };
  const escalated = s.confidence < LOW_CONFIDENCE;
  if (escalated) {
    pick = pick.model === 'haiku' || pick.model === 'sonnet'
      ? { ...pick, model: MODELS[rankOf(MODELS, pick.model) + 1]! }
      : { ...pick, effort: EFFORTS[Math.min(EFFORTS.length - 1, rankOf(EFFORTS, pick.effort) + 1)]! };
  }
  if (pick.model === 'haiku' && (pick.effort === 'high' || pick.effort === 'xhigh')) pick = { ...pick, model: 'sonnet' };
  const rec = atLeast(pick, floor);
  const clamped = rec.model !== pick.model || rec.effort !== pick.effort;
  const why = [`Haiku ${s.model}/${s.effort} (${s.task_class}, confidence ${s.confidence.toFixed(2)})`];
  if (escalated) why.push('low confidence: one tier up');
  if (clamped) why.push(risk.risky ? `risk floor ${floor.model}/${floor.effort} (${risk.hits.slice(0, 3).join(', ')})` : `floor ${floor.model}/${floor.effort}`);
  return { ...rec, floor, risky: risk.risky, hits: risk.hits, escalated, clamped, reason: why.join('; ') };
}

/** Pure: the rule route with the recommendation applied. Risky work: Opus reviews, the lead does not do it itself, tier at least hard. */
export function applyRecommendation(rule: WorkRoute, rec: Recommendation): WorkRoute {
  const tier: WorkTier = rec.risky && rankOf(TIER_ORDER, rule.tier) < rankOf(TIER_ORDER, 'hard') ? 'hard' : rule.tier;
  return {
    tier,
    model: rec.model,
    effort: rec.effort,
    reviewer: rec.risky ? higher(MODELS, rule.reviewer, 'opus') : rule.reviewer,
    lead_may_do: rule.lead_may_do && !rec.risky && rankOf(MODELS, rec.model) <= rankOf(MODELS, 'sonnet'),
    reason: `${rule.reason}; model router (RT-1526): ${rec.model}/${rec.effort}, ${rec.reason}`,
  };
}

/** A stored reading as a suggestion; anything malformed is no reading. */
export function suggestionOf(row: {
  task_class?: unknown; model?: unknown; effort?: unknown; confidence?: unknown; reason?: unknown; est_hours?: unknown; slices?: unknown;
} | null): Suggestion | null {
  if (!row) return null;
  const model = MODELS.includes(row.model as WorkModel) && row.model !== 'fable' ? (row.model as WorkModel) : null;
  const effort = EFFORTS.includes(row.effort as WorkEffort) ? (row.effort as WorkEffort) : null;
  const confidence = Number(row.confidence);
  if (!model || !effort || !Number.isFinite(confidence)) return null;
  const hours = row.est_hours === null || row.est_hours === undefined ? NaN : Number(row.est_hours);
  const slices = row.slices === null || row.slices === undefined ? NaN : Number(row.slices);
  return {
    task_class: String(row.task_class ?? ''), model, effort, confidence: Math.min(1, Math.max(0, confidence)), reason: String(row.reason ?? '').slice(0, 300),
    est_hours: Number.isFinite(hours) && hours >= 0 ? Math.min(1_000, Math.round(hours * 10) / 10) : null,
    slices: Number.isFinite(slices) && slices >= 1 ? Math.min(50, Math.floor(slices)) : null,
  };
}

// ---- Dispatch hook ----

export interface RouterPlan { mode: 'shadow' | 'on'; suggestion: Suggestion | null; rec: Recommendation; route: WorkRoute }

export async function scopePaths(env: Env, requestId: number): Promise<string[]> {
  const scope = await env.DB.prepare('SELECT paths FROM work_scopes WHERE request_id = ?').bind(requestId).first<{ paths: string }>();
  return parsePaths(scope?.paths ?? '', requestId);
}

export function parsePaths(raw: string, requestId: number): string[] {
  if (!raw) return [];
  try {
    const paths = JSON.parse(raw) as unknown;
    return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string') : [];
  } catch (error) {
    console.warn(JSON.stringify({ event: 'model_router_scope_unreadable', request_id: requestId, error: String(error) }));
    return [];
  }
}

/**
 * The router's plan for one cloud routing, or null when it is off. A failed read never breaks the dispatch: it is logged
 * and the rule route stands (the same as shadow).
 */
export async function planModelRoute(
  env: Env, args: { request_id: number; rule: WorkRoute; locked: boolean; input: RouteInput }, now: number,
): Promise<RouterPlan | null> {
  try {
    const setting = await routerSetting(env, now);
    if (setting.mode === 'off') return null;
    const [stored, paths] = await Promise.all([
      env.DB.prepare("SELECT task_class, model, effort, confidence, reason FROM model_router_triage WHERE request_id = ? AND state = 'ok'")
        .bind(args.request_id).first<Record<string, unknown>>(),
      scopePaths(env, args.request_id),
    ]);
    const guard = guardSuggestion(suggestionOf(stored));
    const suggestion = guard.suggestion;
    const risk = withGuardHits(riskOf({ ...args.input, paths, rule_tier: args.rule.tier }), guard.hits);
    const rec = recommend(args.rule, floorOf(args.rule, args.locked, risk.risky), risk, suggestion);
    return { mode: setting.mode, suggestion, rec, route: applyRecommendation(args.rule, rec) };
  } catch (error) {
    console.error(JSON.stringify({ event: 'model_router_plan_failed', request_id: args.request_id, error: String(error) }));
    return null;
  }
}

/** One comparison row per routing (recommendation vs the route really used); never breaks the dispatch it measures. */
export async function recordModelDecision(env: Env, requestId: number, plan: RouterPlan, actual: WorkRoute, now: number): Promise<void> {
  try {
    const s = plan.suggestion;
    await env.DB.prepare(
      `INSERT INTO model_router_decisions (request_id, lane, mode, task_class, risky, floor_model, floor_effort, suggested_model, suggested_effort,
         confidence, rec_model, rec_effort, actual_model, actual_effort, applied, reason, decided_at)
       VALUES (?, 'cloud', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(requestId, plan.mode, s?.task_class ?? '', plan.rec.risky ? 1 : 0, plan.rec.floor.model, plan.rec.floor.effort, s?.model ?? '', s?.effort ?? '',
      s?.confidence ?? 0, plan.rec.model, plan.rec.effort, actual.model, actual.effort, plan.mode === 'on' ? 1 : 0, plan.rec.reason.slice(0, 500),
      new Date(now).toISOString()).run();
    console.info(JSON.stringify({
      event: plan.mode === 'on' ? 'model_router_applied' : 'model_router_shadow', request_id: requestId, task_class: s?.task_class ?? '',
      rec: `${plan.rec.model}/${plan.rec.effort}`, actual: `${actual.model}/${actual.effort}`, risky: plan.rec.risky,
    }));
    if (plan.mode === 'shadow' && s) await noticeWhenReady(env, now);
  } catch (error) {
    console.error(JSON.stringify({ event: 'model_router_record_failed', request_id: requestId, error: String(error) }));
  }
}

/** Once 50 requests are compared, the owner gets one hub notice that the switch may be turned on. */
async function noticeWhenReady(env: Env, now: number): Promise<void> {
  if (await getSetting(env, READY_KEY)) return;
  const compared = await comparedCount(env);
  if (compared < COMPARE_TARGET) return;
  await setSetting(env, READY_KEY, new Date(now).toISOString(), new Date(now).toISOString());
  await raiseOwnerAlert(env, {
    playbook: 'hub_notice', dedupe: 'model_router_ready',
    title: `Bộ điều phối model đã so sánh đủ ${compared} yêu cầu`,
    detail: 'Xem get_model_router_report (chi phí mỗi việc hoàn thành theo loại) rồi bật set_model_router mode "on" nếu đề xuất rẻ hơn mà không rớt chất lượng.',
  }, now);
}
