import type { Env } from '../env';
import type { Ctx } from './context';
import { addComment } from './workflow';
import { raiseOwnerAlert } from './ownerAlerts';
import { activeProbes, checkProbeUrl, type Fetch } from './postReleaseSignals';
import { DEFAULT_TARGETS } from './projectSlo';

/**
 * Incident runbooks (RT-1174). When an alert opens an incident, the hub classifies it into one of eight kinds and runs
 * that kind's safe steps itself: read-only probes and checks, never a write to a product. The first attempt runs at
 * once; a cause that is not clear yet is checked again after RECHECK_MS by the cron sweep. The owner is told only when
 * the recheck also fails (state "failed"); a healed incident leaves a comment on its request and no notice.
 */

export type RunbookKind = 'http_5xx' | 'timeout' | 'key_expired' | 'sync_lag' | 'db_slow' | 'queue_backlog' | 'cert_expiry' | 'backup_stale';
export type StepName = 'reprobe' | 'latency' | 'kit_keys' | 'quiet' | 'escalate';
export type StepResult = 'ok' | 'fail' | 'wait';

export const RECHECK_MS = 5 * 60_000;
export const MAX_ATTEMPTS = 2;
const LATENCY_WINDOW_MS = 30 * 60_000;
const PROBE_TIMEOUT_MS = 8_000;
const RUNBOOKS: Record<RunbookKind, { match: RegExp; steps: StepName[] }> = {
  http_5xx: { match: /\b50[234]\b(?!\s*ms)|(?:http|status)\s*500\b|bad gateway|service unavailable|gateway time-?out|\b5xx\b/i, steps: ['reprobe'] },
  timeout: { match: /time-?out|timed out|quá hạn phản hồi|không phản hồi/i, steps: ['reprobe', 'latency'] },
  key_expired: { match: /h[eế]t h[aạ]n (kh[oó]a|token|key)|expired (key|token|credential)|token expired|key expired|\b401\b|unauthori[sz]ed|revoked/i, steps: ['kit_keys'] },
  sync_lag: { match: /đồng bộ (trễ|chậm|lỗi)|dong bo (tre|cham)|sync(hroni[sz]ation)? (lag|delay|stale|behind)/i, steps: ['quiet'] },
  db_slow: { match: /(db|database|sql|truy vấn|query).{0,20}(slow|chậm|latency)|slow (query|database|db)|\bdb\b.{0,10}chậm/i, steps: ['latency', 'quiet'] },
  queue_backlog: { match: /(queue|hàng đợi).{0,20}(backlog|full|đầy|tồn|stuck|kẹt)|stuck jobs?|queue backlog/i, steps: ['quiet'] },
  cert_expiry: { match: /\bcert(ificate)?\b|\btls\b|\bssl\b|chứng chỉ/i, steps: ['reprobe', 'escalate'] },
  backup_stale: { match: /backup|sao lưu/i, steps: ['escalate'] },
};

/** Order matters: the more specific wordings first, so "502 on database" is an HTTP fault and "key expired 401" a key one. */
const ORDER: RunbookKind[] = ['db_slow', 'queue_backlog', 'sync_lag', 'http_5xx', 'cert_expiry', 'key_expired', 'backup_stale', 'timeout'];
export const KINDS: RunbookKind[] = [...ORDER];

export const stepsOf = (kind: RunbookKind): StepName[] => RUNBOOKS[kind].steps;

/** The runbook an alert text belongs to, or null when none of the eight applies (the incident goes the usual way). */
export function classifyIncident(text: string): RunbookKind | null {
  for (const kind of ORDER) if (RUNBOOKS[kind].match.test(text)) return kind;
  return null;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const RUNBOOK_ACTOR: Ctx['actor'] = { kind: 'agent', id: 'system:runbook', name: 'Runbook sự cố', source: 'mcp' } as Ctx['actor'];

interface RunRow { id: number; project_id: string; request_id: number; kind: RunbookKind; severity: 'critical' | 'warning'; title: string; state: string; attempts: number; steps: string; created_at: string }
export interface RunbookDeps { fetcher?: Fetch; sleep?: (ms: number) => Promise<void> }

async function targetsOf(env: Env, projectId: string): Promise<{ url: string; expect: number | null }[]> {
  const probes = await activeProbes(env, projectId);
  if (probes.length) return probes.map((p) => ({ url: p.url, expect: p.expect_status }));
  const { results } = await env.DB.prepare("SELECT app FROM infra_apps WHERE project_id = ? AND role = 'app' ORDER BY app LIMIT 2").bind(projectId).all<{ app: string }>();
  return results.map((a) => ({ url: `https://${a.app}.fly.dev/`, expect: null }));
}

async function probeOnce(fetcher: Fetch, url: string, expect: number | null): Promise<boolean> {
  try {
    const res = await fetcher(checkProbeUrl(url), { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), headers: { 'user-agent': 'rt-hub-runbook/1' } });
    await res.body?.cancel();
    return expect === null ? res.status < 400 : res.status === expect;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'runbook_probe_failed', error: error instanceof Error ? error.name : 'fetch failed' }));
    return false;
  }
}

/** Every target of the project answers well, on one of two tries two seconds apart. No target registered is "wait": nothing to read. */
async function reprobe(env: Env, run: RunRow, deps: RunbookDeps): Promise<{ result: StepResult; note: string }> {
  const targets = await targetsOf(env, run.project_id);
  if (targets.length === 0) return { result: 'wait', note: 'no probe target registered' };
  const fetcher = deps.fetcher ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await sleep(2_000);
    const answers = await Promise.all(targets.map((t) => probeOnce(fetcher, t.url, t.expect)));
    if (answers.every(Boolean)) return { result: 'ok', note: `${targets.length} target(s) answer` };
  }
  return { result: 'fail', note: `${targets.length} target(s) still failing` };
}

/** Probe latency of the last 30 minutes (hub SLO samples) is inside the project's p95 target and the last probe was up. */
async function latency(env: Env, run: RunRow, now: number): Promise<{ result: StepResult; note: string }> {
  const { results } = await env.DB.prepare(
    "SELECT ok, latency_ms FROM slo_samples WHERE project_id = ? AND source = 'probe' AND simulated = 0 AND ts >= ? ORDER BY ts",
  ).bind(run.project_id, iso(now - LATENCY_WINDOW_MS)).all<{ ok: number; latency_ms: number | null }>();
  if (results.length < 2) return { result: 'wait', note: 'fewer than 2 probe samples in 30 min' };
  const target = (await env.DB.prepare('SELECT p95_ms FROM project_slo WHERE project_id = ?').bind(run.project_id).first<number>('p95_ms')) ?? DEFAULT_TARGETS.p95_ms;
  const times = results.filter((r) => r.latency_ms !== null).map((r) => r.latency_ms!).sort((a, b) => a - b);
  const p95 = times.length ? times[Math.min(times.length - 1, Math.ceil(times.length * 0.95) - 1)]! : null;
  const lastUp = results[results.length - 1]!.ok === 1;
  return lastUp && p95 !== null && p95 <= target ? { result: 'ok', note: `p95 ${p95} ms <= ${target} ms` } : { result: 'fail', note: `p95 ${p95 ?? 'n/a'} ms, last probe ${lastUp ? 'up' : 'down'}` };
}

/** No key of the project is revoked or past its expiry (the daily kit expiry job renews what it can). */
async function kitKeys(env: Env, run: RunRow, now: number): Promise<{ result: StepResult; note: string }> {
  const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM kit_key_meta WHERE project_id = ?').bind(run.project_id).first<{ n: number }>('n');
  // No key of ours on record: the expired credential is a third party's, which the hub cannot judge or renew.
  if (!total) return { result: 'fail', note: 'no kit key on record for this project; cannot verify' };
  const bad = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM kit_key_meta WHERE project_id = ? AND (last_status = 'revoked' OR (expires_at <> '' AND expires_at < ?))",
  ).bind(run.project_id, iso(now)).first<{ n: number }>('n');
  return (bad ?? 0) === 0 ? { result: 'ok', note: 'no revoked or expired kit key' } : { result: 'fail', note: `${bad} kit key(s) revoked or expired` };
}

/** The product sent no further alert on this incident since the run began; only judged on a recheck. */
async function quiet(env: Env, run: RunRow): Promise<{ result: StepResult; note: string }> {
  if (run.attempts < 1) return { result: 'wait', note: 'judged on the recheck' };
  const again = await env.DB.prepare('SELECT COUNT(*) AS n FROM alert_incidents WHERE project_id = ? AND request_id = ? AND last_at > ?')
    .bind(run.project_id, run.request_id, run.created_at).first<{ n: number }>('n');
  return (again ?? 0) === 0 ? { result: 'ok', note: 'no repeat alert since the run began' } : { result: 'fail', note: 'the alert repeated' };
}

async function runStep(env: Env, step: StepName, run: RunRow, now: number, deps: RunbookDeps) {
  if (step === 'reprobe') return reprobe(env, run, deps);
  if (step === 'latency') return latency(env, run, now);
  if (step === 'kit_keys') return kitKeys(env, run, now);
  if (step === 'escalate') return { result: 'fail' as StepResult, note: 'no safe automatic step; the owner decides' };
  return quiet(env, run);
}

const notifyFailed = (env: Env, run: Pick<RunRow, 'severity' | 'request_id' | 'title' | 'project_id'>, now: number) => raiseOwnerAlert(env, {
  playbook: run.severity === 'critical' ? 'incident_critical' : 'incident_warning',
  title: `RT-${String(run.request_id).padStart(4, '0')}: ${run.title}`.slice(0, 200), detail: run.project_id, requestId: run.request_id, dedupe: `incident:${run.request_id}`,
}, now);

/** A run that threw is settled as failed and the owner told, so it never sticks in "checking". */
async function failBroken(env: Env, run: RunRow, error: unknown, now: number): Promise<void> {
  console.error(JSON.stringify({ event: 'runbook_failed', run: run.id, error: String(error) }));
  await notifyFailed(env, run, now);
  await env.DB.prepare("UPDATE runbook_runs SET state = 'failed', steps = ?, finished_at = ? WHERE id = ?").bind(`error: ${String(error).slice(0, 300)}`, iso(now), run.id).run();
}

/** One attempt of a run: every step of its runbook; settles the run to healed or failed, or leaves it for a recheck. */
async function attempt(env: Env, defer: Ctx['defer'], run: RunRow, now: number, deps: RunbookDeps): Promise<'healed' | 'failed' | 'checking'> {
  const lines: string[] = [];
  let healed = true;
  for (const step of stepsOf(run.kind)) {
    const r = await runStep(env, step, run, now, deps);
    lines.push(`#${run.attempts + 1} ${step}: ${r.result} (${r.note})`);
    if (r.result !== 'ok') healed = false;
  }
  const attempts = run.attempts + 1;
  const state = healed ? 'healed' : attempts >= MAX_ATTEMPTS ? 'failed' : 'checking';
  const steps = [run.steps, ...lines].filter(Boolean).join('\n');
  await env.DB.prepare('UPDATE runbook_runs SET state = ?, attempts = ?, steps = ?, due_at = ?, finished_at = ? WHERE id = ?')
    .bind(state, attempts, steps, state === 'checking' ? iso(now + RECHECK_MS) : '', state === 'checking' ? '' : iso(now), run.id).run();
  const ctx: Ctx = { env, actor: RUNBOOK_ACTOR, defer };
  // The owner notice goes first: a failing comment must never swallow it.
  if (state === 'failed') await notifyFailed(env, run, now);
  const body = state === 'healed' ? `Runbook "${run.kind}" tự chữa xong, không cần báo chủ dự án.\n\n${steps}`
    : state === 'failed' ? `Runbook "${run.kind}" chưa chữa được sau ${attempts} lần; báo chủ dự án.\n\n${steps}` : '';
  if (body) {
    try { await addComment(ctx, run.request_id, { body }); } catch (error) { console.error(JSON.stringify({ event: 'runbook_comment_failed', run: run.id, error: String(error) })); }
  }
  return state;
}

/**
 * Starts the runbook of a freshly opened incident. Returns the kind when one applies (the caller then holds back the
 * owner notice, the run raises it if it fails) or null when no runbook fits.
 */
export async function startRunbook(
  env: Env, defer: Ctx['defer'], input: { projectId: string; requestId: number; severity: 'critical' | 'warning'; title: string; text: string }, now: number, deps: RunbookDeps = {},
): Promise<RunbookKind | null> {
  const kind = classifyIncident(`${input.title}\n${input.text}`);
  if (!kind) return null;
  const row = await env.DB.prepare(
    `INSERT INTO runbook_runs (project_id, request_id, kind, severity, title, created_at) VALUES (?, ?, ?, ?, ?, ?)
     RETURNING id, project_id, request_id, kind, severity, title, state, attempts, steps, created_at`,
  ).bind(input.projectId, input.requestId, kind, input.severity, input.title.slice(0, 200), iso(now)).first<RunRow>();
  if (!row) return null;
  defer(attempt(env, defer, row, now, deps).catch((error: unknown) => failBroken(env, row, error, now)));
  return kind;
}

/** Cron: reruns the runs whose recheck is due. Returns how many were rerun. */
export async function runRunbookSweep(env: Env, defer: Ctx['defer'], now: number, deps: RunbookDeps = {}): Promise<{ rechecked: number; healed: number; failed: number }> {
  const { results } = await env.DB.prepare(
    "SELECT id, project_id, request_id, kind, severity, title, state, attempts, steps, created_at FROM runbook_runs WHERE state = 'checking' AND due_at <= ? ORDER BY id LIMIT 20",
  ).bind(iso(now)).all<RunRow>();
  const out = { rechecked: 0, healed: 0, failed: 0 };
  for (const run of results) {
    out.rechecked++;
    try {
      const state = await attempt(env, defer, run, now, deps);
      if (state === 'healed') out.healed++;
      if (state === 'failed') out.failed++;
    } catch (error) {
      await failBroken(env, run, error, now);
      out.failed++;
    }
  }
  return out;
}

export interface RunbookKindReport { kind: RunbookKind; runs: number; healed: number; failed: number; checking: number; heal_rate: number | null }
export interface RunbookReport { generated_at: string; days: number; kinds: RunbookKindReport[]; total: { runs: number; healed: number; failed: number; heal_rate: number | null } }

/** Self-heal rate = healed / (healed + failed) over the window; runs still checking are not counted yet. */
export async function runbookReport(env: Env, now: number, days = 30): Promise<RunbookReport> {
  const { results } = await env.DB.prepare(
    "SELECT kind, state, COUNT(*) AS n FROM runbook_runs WHERE created_at >= ? GROUP BY kind, state",
  ).bind(iso(now - days * 86_400_000)).all<{ kind: RunbookKind; state: string; n: number }>();
  const rate = (healed: number, failed: number): number | null => (healed + failed ? Math.round((healed / (healed + failed)) * 1000) / 1000 : null);
  const kinds = KINDS.map((kind): RunbookKindReport => {
    const of = (state: string) => results.find((r) => r.kind === kind && r.state === state)?.n ?? 0;
    const healed = of('healed'), failed = of('failed'), checking = of('checking');
    return { kind, runs: healed + failed + checking, healed, failed, checking, heal_rate: rate(healed, failed) };
  });
  const healed = kinds.reduce((s, k) => s + k.healed, 0), failed = kinds.reduce((s, k) => s + k.failed, 0);
  return { generated_at: iso(now), days, kinds, total: { runs: kinds.reduce((s, k) => s + k.runs, 0), healed, failed, heal_rate: rate(healed, failed) } };
}
