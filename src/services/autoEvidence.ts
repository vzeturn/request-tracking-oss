import type { Actor, Env } from '../env';
import { AUTO_EVIDENCE_KEYS, type AutoEvidenceDto, type AutoEvidenceItem, type AutoEvidenceKey, type AutoEvidenceState } from '../shared';
import { currentCheck, type CheckState } from './acceptGate';
import { eventStmt, type Ctx } from './context';
import { shippedRefs } from './evidenceDelivery';
import { readTestReport, type TestReport } from './testReport';

/**
 * RT-1440 (ADR 0154): the evidence of a delivery the hub can gather without anyone typing it: the PR/commit named in the
 * delivery or carried by a deploy, the signed deploy bundle linked to the request, the post-release watch of that deploy,
 * the test report, the work log and the AI acceptance check of the current delivery. One snapshot per request is kept
 * (auto_evidence) and an `auto_evidence` event is logged whenever an item changes state.
 * RT-1598 (ADR 0167): a deploy not linked to the request still counts when it is a release of the same project whose
 * commit the delivery names (a merge SHA shipped with other work), together with that release's watch; and when no release
 * reached RT at all (a session deployed with the project's own gate), the running version the delivery read from the
 * service's /health/version is the deploy evidence.
 */
export const AUTO_EVIDENCE_EVENT = 'auto_evidence';
/** Setting: "off" stops acceptance on complete evidence (the evidence is still gathered); anything else keeps it on. */
export const EVIDENCE_ACCEPT_KEY = 'auto_accept_evidence';
/** Work that ships code: it needs a PR or commit, a deploy, a post-release watch and tests. */
const CODE_TYPES = new Set(['bug', 'change', 'feature']);
const COLLECTOR: Actor = { kind: 'owner', id: 'system:auto-evidence', name: 'Hệ thống (bằng chứng tự thu)', source: 'web' };

export interface EvidenceFacts {
  type: string;
  /** solution + result + verification of the delivery. */
  text: string;
  /** Deploy bundles linked to the request since its last reopen, newest first. */
  deploys: { commit_sha: string; created_at: string }[];
  /** The latest post-release watch of the request since its last reopen. */
  watch: { state: string; deploy_ref: string } | null;
  tests: TestReport | null;
  work: { count: number; hours: number };
  ai: CheckState;
}

export const EVIDENCE_LABEL: Record<AutoEvidenceKey, string> = {
  code: 'Mã nguồn', deploy: 'Triển khai', canary: 'Theo dõi sau phát hành', tests: 'Kiểm thử', work_log: 'Nhật ký công việc', ai_check: 'Kiểm AI',
};
const short = (sha: string): string => sha.slice(0, 7);

const HEALTH_VERSION = /health\/version/i;
/** A commit, optionally behind a semver and "+" as a /health/version reports it ("1.5.12+89d45ff"). */
const VERSION_SHA = /(?:\bv?\d+\.\d+\.\d+\+)?\b[0-9a-f]{7,40}\b/gi;

/** The running version a delivery line naming /health/version reports, or null. Pure. */
export function healthVersion(text: string): string | null {
  for (const line of text.split('\n')) {
    if (!HEALTH_VERSION.test(line)) continue;
    for (const m of line.matchAll(VERSION_SHA)) {
      const hex = m[0].slice(m[0].lastIndexOf('+') + 1);
      if (/[a-f]/i.test(hex) && /\d/.test(hex)) return m[0].toLowerCase();
    }
  }
  return null;
}

/** The same commit: one is a prefix of the other, both at least 7 hex long. */
const sameCommit = (sha: string, named: string[]): boolean => {
  const a = sha.toLowerCase();
  return a.length >= 7 && named.some((c) => c.length >= 7 && (a.startsWith(c) || c.startsWith(a)));
};
const item = (key: AutoEvidenceKey, state: AutoEvidenceState, detail: string, link?: string): AutoEvidenceItem =>
  (link ? { key, state, detail, link } : { key, state, detail });

function codeItem(facts: EvidenceFacts, code: boolean): AutoEvidenceItem {
  const refs = shippedRefs(facts.text);
  const commits = [...new Set([...refs.commits, ...facts.deploys.map((d) => d.commit_sha.toLowerCase()).filter(Boolean)])];
  if (refs.pull_requests.length || commits.length) {
    const parts = [
      refs.pull_requests.length ? `PR: ${refs.pull_requests.slice(0, 3).join(', ')}` : '',
      commits.length ? `commit: ${commits.slice(0, 3).map(short).join(', ')}` : '',
    ].filter(Boolean);
    return item('code', 'ok', parts.join('; '), refs.pull_requests[0]);
  }
  return code ? item('code', 'missing', 'Chưa thấy PR hay commit trong bàn giao hoặc bản phát hành.') : item('code', 'na', 'Không cần cho loại yêu cầu này.');
}

function deployItem(facts: EvidenceFacts, code: boolean): AutoEvidenceItem {
  const latest = facts.deploys[0];
  if (latest) {
    const more = facts.deploys.length > 1 ? ` (+${facts.deploys.length - 1} bản trước)` : '';
    return item('deploy', 'ok', `Bản phát hành ${short(latest.commit_sha) || '(không commit)'} lúc ${latest.created_at}${more}`);
  }
  const running = healthVersion(facts.text);
  if (running) return item('deploy', 'ok', `Bản đang chạy ${running} theo /health/version trong bàn giao (không có bản phát hành gửi về RT).`);
  return code ? item('deploy', 'missing', 'Chưa có bản phát hành nào gắn với yêu cầu này.') : item('deploy', 'na', 'Không cần cho loại yêu cầu này.');
}

const WATCH: Record<string, [AutoEvidenceState, string]> = {
  healthy: ['ok', 'Ổn định sau phát hành'],
  watching: ['pending', 'Đang theo dõi sau phát hành'],
  regressed: ['failed', 'Lỗi tăng sau phát hành'],
  rolled_back: ['failed', 'Đã quay lui bản phát hành'],
  expired: ['missing', 'Hết cửa sổ theo dõi mà không có tín hiệu'],
};

function canaryItem(facts: EvidenceFacts, code: boolean): AutoEvidenceItem {
  if (facts.watch) {
    const [state, text] = WATCH[facts.watch.state] ?? ['missing', `Trạng thái theo dõi lạ: ${facts.watch.state}`];
    return item('canary', state, `${text} (${short(facts.watch.deploy_ref)})`);
  }
  if (facts.deploys.length) return item('canary', 'pending', 'Chờ bắt đầu theo dõi sau phát hành.');
  const running = healthVersion(facts.text);
  if (running) return item('canary', 'na', `Không có bản phát hành gửi về RT nên không có theo dõi tự động; bản ${running} đang chạy theo /health/version.`);
  return code ? item('canary', 'missing', 'Chưa có bản phát hành để theo dõi.') : item('canary', 'na', 'Không cần cho loại yêu cầu này.');
}

function testsItem(facts: EvidenceFacts, code: boolean): AutoEvidenceItem {
  const t = facts.tests;
  if (!t) return code ? item('tests', 'missing', 'Chưa có báo cáo kiểm thử (test_report).') : item('tests', 'na', 'Không cần cho loại yêu cầu này.');
  if (t.failed > 0) return item('tests', 'failed', `${t.failed} lỗi / ${t.passed} đạt (${t.command})`);
  if (t.passed > 0) return item('tests', 'ok', `${t.passed} đạt, 0 lỗi (${t.command})`);
  return item('tests', 'missing', `Báo cáo kiểm thử không có ca nào chạy (${t.command}).`);
}

function workItem(facts: EvidenceFacts): AutoEvidenceItem {
  if (facts.work.count > 0) return item('work_log', 'ok', `${facts.work.count} mục, ${Math.round(facts.work.hours * 10) / 10} giờ`);
  return item('work_log', 'missing', 'Chưa ghi nhật ký công việc (log_work).');
}

const AI: Record<CheckState, [AutoEvidenceState, string]> = {
  pass: ['ok', 'Kiểm AI: đạt mọi tiêu chí'],
  none: ['pending', 'Chưa có kết quả kiểm AI cho lần bàn giao này'],
  fail: ['failed', 'Kiểm AI: còn tiêu chí chưa đạt'],
  missing_evidence: ['failed', 'Kiểm AI: còn tiêu chí thiếu bằng chứng'],
  failed: ['missing', 'Kiểm AI không ra kết luận'],
};

/** The items in AUTO_EVIDENCE_KEYS order; complete when none is missing, pending or failed. Pure. */
export function buildEvidence(facts: EvidenceFacts): { items: AutoEvidenceItem[]; complete: boolean } {
  const code = CODE_TYPES.has(facts.type);
  const [aiState, aiText] = AI[facts.ai];
  const items = [codeItem(facts, code), deployItem(facts, code), canaryItem(facts, code), testsItem(facts, code), workItem(facts), item('ai_check', aiState, aiText)];
  return { items, complete: items.every((i) => i.state === 'ok' || i.state === 'na') };
}

/** "Bằng chứng tự thu: đủ 6/6 mục" or what is still open, for the event and notes. */
export function evidenceSummary(items: AutoEvidenceItem[]): string {
  const needed = items.filter((i) => i.state !== 'na');
  const open = needed.filter((i) => i.state !== 'ok');
  const done = `${needed.length - open.length}/${needed.length} mục`;
  if (open.length === 0) return `Bằng chứng tự thu: đủ ${done}.`;
  return `Bằng chứng tự thu: ${done}; còn ${open.map((i) => `${EVIDENCE_LABEL[i.key]} (${i.detail})`).join('; ')}.`;
}

interface RequestFacts { type: string; solution: string; result: string; verification: string; test_report: string | null; delivered_at: string | null }

/** What a delivery says of itself: the request type, its solution + result + verification, and its test report. */
export interface DeliveryFacts { type: string; text: string; tests: TestReport | null }

/**
 * The facts of a delivery: its own words and tests, plus the deploys, post-release watch, work log and AI check stored
 * for the request. RT-1533 reads them for a delivery that is being sent, before it is stored.
 */
export async function gatherFacts(env: Env, id: number, delivery: DeliveryFacts): Promise<EvidenceFacts> {
  // A deploy or watch from before the last reopen shipped the earlier attempt, not this delivery.
  const since = "COALESCE((SELECT MAX(e.created_at) FROM events e WHERE e.request_id = ? AND e.kind = 'action:reopen'), '')";
  const [deploys, watch, work, check] = await Promise.all([
    env.DB.prepare(
      `SELECT b.commit_sha, b.created_at FROM evidence_links l JOIN evidence_bundles b ON b.id = l.bundle_id
        WHERE l.request_id = ? AND b.kind = 'deploy' AND b.created_at >= ${since} ORDER BY b.created_at DESC LIMIT 5`,
    ).bind(id, id).all<{ commit_sha: string; created_at: string }>(),
    env.DB.prepare(`SELECT state, deploy_ref FROM post_release_watch WHERE request_id = ? AND started_at >= ${since} ORDER BY id DESC LIMIT 1`)
      .bind(id, id).first<{ state: string; deploy_ref: string }>(),
    env.DB.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(hours), 0) AS hours FROM work_logs WHERE request_id = ?')
      .bind(id).first<{ count: number; hours: number }>(),
    currentCheck(env, id),
  ]);
  let found = deploys.results;
  let seen = watch ?? null;
  const named = shippedRefs(delivery.text).commits;
  if (found.length === 0 && named.length > 0) {
    // RT-1598: a release of the project whose commit this delivery names shipped it, even when linked to other requests.
    const project = '(SELECT project_id FROM requests WHERE id = ?)';
    const { results } = await env.DB.prepare(
      `SELECT commit_sha, created_at FROM evidence_bundles WHERE kind = 'deploy' AND commit_sha <> '' AND project_id = ${project}
          AND created_at >= ${since} ORDER BY created_at DESC LIMIT 50`,
    ).bind(id, id).all<{ commit_sha: string; created_at: string }>();
    found = results.filter((b) => sameCommit(b.commit_sha, named)).slice(0, 5);
    if (!seen && found.length > 0) {
      const { results: watches } = await env.DB.prepare(
        `SELECT state, deploy_ref FROM post_release_watch WHERE project_id = ${project} AND started_at >= ${since} ORDER BY id DESC LIMIT 20`,
      ).bind(id, id).all<{ state: string; deploy_ref: string }>();
      seen = watches.find((w) => sameCommit(w.deploy_ref, found.map((b) => b.commit_sha.toLowerCase()))) ?? null;
    }
  }
  return {
    type: delivery.type, text: delivery.text, deploys: found, watch: seen, tests: delivery.tests,
    work: { count: work?.count ?? 0, hours: work?.hours ?? 0 }, ai: check.state,
  };
}

/** The facts of the request's current delivery; null when it was never delivered. */
export async function loadFacts(env: Env, id: number): Promise<{ facts: EvidenceFacts; delivered_at: string } | null> {
  const row = await env.DB.prepare('SELECT type, solution, result, verification, test_report, delivered_at FROM requests WHERE id = ?')
    .bind(id).first<RequestFacts>();
  if (!row?.delivered_at) return null;
  const text = [row.solution, row.result, row.verification].join('\n');
  return { delivered_at: row.delivered_at, facts: await gatherFacts(env, id, { type: row.type, text, tests: readTestReport(row.test_report) }) };
}

/** The evidence of the current delivery read now, without storing it; null when the request was never delivered. */
export async function liveEvidence(env: Env, id: number, now: number): Promise<AutoEvidenceDto | null> {
  const loaded = await loadFacts(env, id);
  if (!loaded) return null;
  return { ...buildEvidence(loaded.facts), delivered_at: loaded.delivered_at, collected_at: new Date(now).toISOString() };
}

interface Stored { delivered_at: string; items_json: string; complete: number; collected_at: string }

function parseItems(json: string): AutoEvidenceItem[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((i): i is AutoEvidenceItem =>
      !!i && typeof i === 'object' && (AUTO_EVIDENCE_KEYS as readonly string[]).includes((i as AutoEvidenceItem).key));
  } catch (error) {
    console.error(JSON.stringify({ event: 'auto_evidence_unreadable', error: String(error) }));
    return [];
  }
}

const signature = (items: AutoEvidenceItem[]): string => items.map((i) => `${i.key}:${i.state}`).join(',');

/**
 * Gathers the evidence of the request's current delivery and attaches it (snapshot + an `auto_evidence` event when an
 * item changed state). Returns the snapshot; null when the request was never delivered.
 */
export async function collectEvidence(env: Env, id: number, now: number): Promise<AutoEvidenceDto | null> {
  const live = await liveEvidence(env, id, now);
  if (!live) return null;
  const stored = await env.DB.prepare('SELECT delivered_at, items_json, complete, collected_at FROM auto_evidence WHERE request_id = ?')
    .bind(id).first<Stored>();
  const json = JSON.stringify(live.items);
  const same = stored?.delivered_at === live.delivered_at;
  if (same && stored.items_json === json) return { ...live, collected_at: stored.collected_at };
  const changed = !same || signature(parseItems(stored.items_json)) !== signature(live.items);
  const ctx: Ctx = { env, actor: COLLECTOR, defer: () => undefined };
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO auto_evidence (request_id, delivered_at, items_json, complete, collected_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (request_id) DO UPDATE SET delivered_at = excluded.delivered_at, items_json = excluded.items_json,
         complete = excluded.complete, collected_at = excluded.collected_at`,
    ).bind(id, live.delivered_at, json, live.complete ? 1 : 0, live.collected_at),
    ...(changed ? [eventStmt(ctx, id, AUTO_EVIDENCE_EVENT, evidenceSummary(live.items), live.collected_at)] : []),
  ]);
  return live;
}

/** The stored snapshot of the given delivery; null when none was taken for it yet. */
export async function readAutoEvidence(env: Env, id: number, deliveredAt: string): Promise<AutoEvidenceDto | null> {
  const stored = await env.DB.prepare('SELECT delivered_at, items_json, complete, collected_at FROM auto_evidence WHERE request_id = ?')
    .bind(id).first<Stored>();
  if (!stored || stored.delivered_at !== deliveredAt) return null;
  return { items: parseItems(stored.items_json), complete: stored.complete === 1, delivered_at: stored.delivered_at, collected_at: stored.collected_at };
}
