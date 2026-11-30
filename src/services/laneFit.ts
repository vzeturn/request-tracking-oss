import type { Env } from '../env';
import type { TaskClass } from '../ai/modelRouter';

/**
 * Lane fit (RT-1624, ADR 0171): every request goes to the lane whose capability covers it 100%, so one run finishes it
 * without a hand-back. The contract below is the one source the hub lanes, the router cron and the docs read. Pure,
 * except the routing-miss feedback at the end.
 */

export const LANES = ['hub_code', 'hub_code_risky', 'hub_plan', 'session'] as const;
export type Lane = (typeof LANES)[number];

export const HUB_LANES = ['hub_code', 'hub_code_risky', 'hub_plan'] as const;
export type HubLane = (typeof HUB_LANES)[number];

/**
 * RT-1621 (ADR 0173): the default router confidence each hub lane needs; below it a session takes the request. Runtime
 * setting `lane_fit` (laneTuning.ts) overrides them until its expiry. The plain lane has no second reader, so it keeps
 * the router's own "unsure" line (0.6); the risky lane ends in an independent review and the plan lane cuts the work
 * into tested slices, so both take the 0.55+ readings the router gives large money and migration work.
 */
export const LANE_MIN_CONFIDENCE: Readonly<Record<HubLane, number>> = Object.freeze({ hub_code: 0.6, hub_code_risky: 0.55, hub_plan: 0.55 });
/** RT-1621: hand-backs (of the lanes' current capability) after which a request goes to a session whatever lane fits. */
export const LANE_MAX_MISSES = 2;
/**
 * RT-1621: the capability version of each lane, stored on a routing miss. A miss excludes its lane only while the lane
 * still has that capability: bump a lane's number when it learns to finish what it used to hand back, and older misses
 * stop counting. 2 = RT-1621 (risky lane, slice plans, the hand-back rules of ADR 0173); 1 = everything before.
 */
export const LANE_CAPABILITY: Readonly<Record<Lane, number>> = Object.freeze({ hub_code: 2, hub_code_risky: 2, hub_plan: 2, session: 1 });
/** One hub code job (or one slice of a hub plan) finishes at most this many hours of work. */
export const LANE_MAX_HOURS = 2;

export interface LaneContract {
  classes: readonly TaskClass[];
  /** no: risky work never; yes: risky work allowed (money, schema, integrations); any: whatever the floor says. */
  risky: 'no' | 'yes' | 'any';
  min_confidence: number;
  /** Hours of one job; for hub_plan the hours of one slice. Null: no limit (a session). */
  max_hours: number | null;
  summary: string;
}

const PLAIN: readonly TaskClass[] = ['docs_config', 'ui', 'bugfix', 'feature'];
const RISKY: readonly TaskClass[] = ['money', 'data_migration', 'integration'];

export const LANE_CONTRACT: Readonly<Record<Lane, LaneContract>> = {
  hub_code: {
    classes: PLAIN, risky: 'no', min_confidence: LANE_MIN_CONFIDENCE.hub_code, max_hours: LANE_MAX_HOURS,
    summary: 'hub code job: docs, config, UI, bug fixes and features, not risky, at most 2 h',
  },
  hub_code_risky: {
    classes: RISKY, risky: 'yes', min_confidence: LANE_MIN_CONFIDENCE.hub_code_risky, max_hours: LANE_MAX_HOURS,
    summary: 'hub code job with the risky checks: money, data migration and integrations, at most 2 h',
  },
  hub_plan: {
    classes: [...PLAIN, ...RISKY], risky: 'any', min_confidence: LANE_MIN_CONFIDENCE.hub_plan, max_hours: LANE_MAX_HOURS,
    summary: 'hub slice plan: work of either hub lane above 2 h, cut into slices of at most 2 h each',
  },
  session: {
    classes: ['security_auth', 'infra_ops', 'investigation'], risky: 'any', min_confidence: 0, max_hours: null,
    summary: 'AI session: security, sign-in and permission work, infrastructure and production operations, investigations, low confidence, device or iMac work, and anything no hub lane covers',
  },
};

export interface LaneInput {
  task_class: string;
  risky: boolean;
  /** The risk floor's hits (riskOf, plus the guard's 'reason:<label>'). */
  hits?: readonly string[];
  confidence: number;
  est_hours?: number | null;
  slices?: number | null;
  requires_imac?: boolean;
  /** Lanes that missed this request at their current capability (routeMisses); not chosen again. */
  excluded?: readonly Lane[];
  /** RT-1621: how many such misses the request has (default: the excluded lanes); max_misses of them end in a session. */
  misses?: number;
  /** RT-1621: the lane_fit setting (laneTuning.ts); the defaults above when not given. */
  min_confidence?: Partial<Record<HubLane, number>>;
  max_misses?: number;
}

export interface LaneFit { lane: Lane; task_class: string; est_hours: number | null; slices: number; reason: string }

/** The kind of a risk hit: 'money:title:x' and 'reason:money' are money; a migrations/ path is migration. */
function hitKind(hit: string): string {
  const [head, second, rest] = hit.split(':');
  if (head === 'reason') return second ?? '';
  if (head === 'path') return /(^|\/)migrations?\//i.test([second, rest].filter(Boolean).join(':')) ? 'migration' : 'path';
  return head ?? '';
}

const isClass = (c: string, list: readonly TaskClass[]): boolean => (list as readonly string[]).includes(c);
/** Risk no hub lane takes, whatever the class: deletion, production operations, a critical tier, a severe incident, a compliance violation. */
const SESSION_ONLY: ReadonlySet<string> = new Set(['data_deletion', 'prod_ops', 'tier', 'severe', 'compliance']);
/** The sign-in words of the risk floor's auth terms: where a person signs in, not how sign-in, secrets or rights work. */
const SIGN_IN_WORD = /^(log ?in|log ?out|sign[ -]?in|dang nhap)$/;

/**
 * RT-1621 (ADR 0173): an auth hit that is only a sign-in word in the title or description ('auth:title:dang nhap', a
 * cashier's drawer sign-in). Passwords, permissions, secrets, tokens, SSO, RLS and every path or reason hit are not.
 */
export function signInWordOnly(hit: string): boolean {
  const [head, where, ...rest] = hit.split(':');
  return head === 'auth' && (where === 'title' || where === 'description') && SIGN_IN_WORD.test(rest.join(':').trim().toLowerCase());
}
/** Auth hits send work to a session, except in an integration (API keys are its trade) and a sign-in word in money work. */
const authStops = (hit: string, cls: string): boolean => hitKind(hit) === 'auth' && cls !== 'integration' && !(cls === 'money' && signInWordOnly(hit));

/**
 * Pure: the lane that finishes the request. A plain class with money or migration hits only is money or data_migration
 * work (the hub's risky lane). Deletion, production, a critical tier, a severe incident or a compliance violation always
 * go to a session, and so do auth hits outside an integration (a bare sign-in word in money work excepted). A lane that
 * missed at its current capability is not chosen again, and max_misses such misses end in a session.
 */
export function laneOf(input: LaneInput): LaneFit {
  const est = typeof input.est_hours === 'number' && Number.isFinite(input.est_hours) && input.est_hours >= 0 ? input.est_hours : null;
  const given = typeof input.slices === 'number' && Number.isFinite(input.slices) && input.slices >= 1 ? Math.floor(input.slices) : 1;
  let cls = input.task_class;
  const maxMisses = input.max_misses ?? LANE_MAX_MISSES;
  const missed = input.misses ?? input.excluded?.length ?? 0;
  const out = (lane: Lane, reason: string, slices = given): LaneFit => {
    if (lane !== 'session' && missed >= maxMisses) {
      return { lane: 'session', task_class: cls, est_hours: est, slices: given, reason: `${missed} hand-backs (limit ${maxMisses}): session` };
    }
    if (lane !== 'session' && input.excluded?.includes(lane)) {
      return { lane: 'session', task_class: cls, est_hours: est, slices: given, reason: `${lane} missed before: session` };
    }
    return { lane, task_class: cls, est_hours: est, slices, reason };
  };
  if (input.requires_imac) return out('session', 'needs the iMac or a device');
  const hits = input.hits ?? [];
  const kinds = new Set(hits.map(hitKind));
  const stop = hits.find((h) => SESSION_ONLY.has(hitKind(h)) || authStops(h, cls));
  if (stop) return out('session', `risk only a session takes: ${stop}`);
  if (input.risky && isClass(cls, PLAIN)) {
    if (kinds.size === 0 || [...kinds].some((k) => k !== 'money' && k !== 'migration')) {
      return out('session', `risky beyond money or schema: ${(input.hits ?? []).slice(0, 3).join(', ') || 'unknown risk'}`);
    }
    cls = kinds.has('money') ? 'money' : 'data_migration';
  }
  const base: HubLane | null = isClass(cls, PLAIN) ? 'hub_code' : isClass(cls, RISKY) ? 'hub_code_risky' : null;
  if (!base) return out('session', `class ${cls || '(none)'} is session work`);
  if (est === null) return out('session', 'no hour estimate');
  const target: HubLane = est > LANE_MAX_HOURS ? 'hub_plan' : base;
  const floor = input.min_confidence?.[target] ?? LANE_MIN_CONFIDENCE[target];
  if (!(input.confidence >= floor)) return out('session', `confidence ${input.confidence.toFixed(2)} below ${floor} (${target})`);
  if (target === 'hub_plan') {
    return out('hub_plan', `${cls} ~${est} h: slices of at most ${LANE_MAX_HOURS} h`, Math.max(given, Math.ceil(est / LANE_MAX_HOURS)));
  }
  return out(base, `${cls} ~${est} h, confidence ${input.confidence.toFixed(2)}`, 1);
}

// ---- Routing-miss feedback ----

export interface RouteMiss { lane: Lane; reason: string }

/**
 * A lane handed the request back (RT-1624): the miss is kept in route_misses (with the reading it replaced) and the
 * router reading is dropped, so the next model_router run reads the request again with the miss reason in the prompt
 * and the missed lane excluded. Both writes in one batch. RT-1621: the miss carries the lane's capability version.
 */
export async function recordRoutingMiss(env: Env, requestId: number, lane: Lane, reason: string, now = Date.now()): Promise<void> {
  if (!LANES.includes(lane)) throw new Error(`recordRoutingMiss: unknown lane '${String(lane)}'`);
  if (!Number.isInteger(requestId) || requestId <= 0) throw new Error(`recordRoutingMiss: bad request id ${requestId}`);
  const prior = await env.DB.prepare(
    'SELECT task_class, model, effort, confidence, reason, risky, lane, est_hours, slices FROM model_router_triage WHERE request_id = ?',
  ).bind(requestId).first<Record<string, unknown>>();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO route_misses (request_id, lane, reason, prior, created_at, capability) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(requestId, lane, reason.slice(0, 500), prior ? JSON.stringify(prior) : '', new Date(now).toISOString(), LANE_CAPABILITY[lane]),
    env.DB.prepare('DELETE FROM model_router_triage WHERE request_id = ?').bind(requestId),
  ]);
  console.warn(JSON.stringify({ event: 'route_miss', request_id: requestId, lane, reason: reason.slice(0, 200) }));
}

/** The misses of several requests that still count (made at the lane's current capability, RT-1621), oldest first. */
export async function routeMisses(env: Env, ids: readonly number[]): Promise<Map<number, RouteMiss[]>> {
  const out = new Map<number, RouteMiss[]>();
  if (ids.length === 0) return out;
  const { results } = await env.DB.prepare(
    `SELECT request_id, lane, reason, capability FROM route_misses WHERE request_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
  ).bind(...ids).all<{ request_id: number; lane: string; reason: string; capability: number }>();
  for (const r of results) {
    if (!LANES.includes(r.lane as Lane) || Number(r.capability) < LANE_CAPABILITY[r.lane as Lane]) continue;
    out.set(r.request_id, [...(out.get(r.request_id) ?? []), { lane: r.lane as Lane, reason: r.reason }]);
  }
  return out;
}
