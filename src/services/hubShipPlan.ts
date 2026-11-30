import type { AcceptVerdict } from '../ai/acceptCheck';
import { redact } from './evidence';
import { riskOf } from './modelRouter';

/**
 * RT-1621 (ADR 0168): the pure half of the hub's ship job: who may ship, how each project ships, what a deploy exit
 * means, whether the running version is the merge, and the numbered verification a delivery carries. hubShip.ts runs it.
 */

/** How one opted-in project ships (setting `hub_ship_projects`, a JSON object keyed by project id). */
export interface ShipProject {
  /**
   * The project's own repo gate, run in the job dir on the code runner. Plain words joined by " && " only. The job dir
   * is the merge commit's tree on a synthetic 'base' commit, so the gate must stamp the version it deploys from the env:
   * HUB_SHIP_SHA (also GIT_COMMIT and SOURCE_VERSION, the same merge SHA), never from `git rev-parse HEAD`.
   */
  deploy: string;
  /** HTTPS endpoint whose body names the running commit (e.g. /health/version). */
  version_url: string;
  /** Kit names injected into the deploy command's environment for this job only. */
  secrets: string[];
  /** Public HTTPS pages the verify pass may read (GET only). */
  pages: string[];
  timeout_s: number;
}

export const SHIP_TIMEOUT_DEFAULT_S = 1800;
const SHIP_TIMEOUT_MAX_S = 3600;
const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,60}$/;
/** Names a kit secret may never take: they would change how the command runs, where its caches live, or the version
 * stamp the ship passes (the runner refuses the same list, deploy/code-runner/ship.mjs RESERVED). */
const RESERVED_NAME = /^(PATH|HOME|LANG|CI|TERM|NO_COLOR|SHELL|ENV|BASH_ENV|IFS|TMPDIR|NODE_OPTIONS|NODE_PATH|LD_.*|DYLD_.*|GIT_.*|MISE_.*|COREPACK_.*|GOMODCACHE|GOCACHE|GOFLAGS|NUGET_PACKAGES|HUB_SHIP_.*|SOURCE_VERSION)$/;
/** One command word list: no expansion, quotes, redirection, pipes or command separators. */
const WORDS = /^[A-Za-z0-9_./:=@+,%-]+(?: [A-Za-z0-9_./:=@+,%-]+)*$/;

export function safeDeployCommand(cmd: string): boolean {
  if (cmd.length === 0 || cmd.length > 300) return false;
  return cmd.split(' && ').every((part) => WORDS.test(part));
}

const httpsUrl = (value: unknown): string | null => {
  if (typeof value !== 'string' || value.length > 300) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
};

/** The opted-in projects; an entry with any invalid field is left out whole (never shipped half-configured). */
export function parseShipProjects(json: string): Map<string, ShipProject> {
  const out = new Map<string, ShipProject>();
  let parsed: unknown;
  try { parsed = JSON.parse(json || '{}'); } catch (error) {
    console.warn(JSON.stringify({ event: 'hub_ship_projects_unreadable', error: String(error).slice(0, 200) }));
    return out;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  for (const [id, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(id) || !raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const deploy = typeof r.deploy === 'string' ? r.deploy.trim() : '';
    const version = httpsUrl(r.version_url);
    const secrets = Array.isArray(r.secrets) ? r.secrets : [];
    const pages = Array.isArray(r.pages) ? r.pages : [];
    if (!safeDeployCommand(deploy) || !version) continue;
    if (secrets.length > 6 || !secrets.every((s) => typeof s === 'string' && SECRET_NAME.test(s) && !RESERVED_NAME.test(s))) continue;
    const pageUrls = pages.map(httpsUrl);
    if (pageUrls.length > 5 || pageUrls.some((p) => p === null)) continue;
    const timeout = Number(r.timeout_s);
    out.set(id, {
      deploy, version_url: version, secrets: [...new Set(secrets as string[])], pages: pageUrls as string[],
      timeout_s: Number.isFinite(timeout) && timeout >= 60 ? Math.min(Math.round(timeout), SHIP_TIMEOUT_MAX_S) : SHIP_TIMEOUT_DEFAULT_S,
    });
  }
  return out;
}

/** Setting `hub_code_ship`: "off" switches it off; otherwise on while hub_easy_until is unset or still ahead. */
export function shipOn(setting: string, hubEasyUntil: string, now: number): boolean {
  if (setting.trim().toLowerCase() === 'off') return false;
  return hubEasyUntil === '' || Date.parse(hubEasyUntil) > now;
}

export interface ShipCandidate {
  status: string; requires_imac: number; owner_hold: number; waiting_on: string; priority: string;
  type: string; severity: string | null; title: string; description: string;
  /** model_router_triage.risky of the request (0 when never read). */
  router_risky: number;
  /** Latest pre-review's owner_only (1 = only the owner may decide). */
  owner_only: number | null;
  /** Paths the merged pull request changed. */
  files: readonly string[];
}

export type ShipPlan = { ok: true } | { ok: false; reason: string };

/** Pure: whether the hub may deploy this merge itself. Risky classes wait for slice 3 (owner thresholds). */
export function planShip(row: ShipCandidate, project: ShipProject | undefined): ShipPlan {
  const no = (reason: string): ShipPlan => ({ ok: false, reason });
  if (!project) return no('dự án chưa bật hub tự triển khai (hub_ship_projects)');
  if (row.status !== 'approved') return no(`yêu cầu đang ở trạng thái ${row.status}`);
  if (row.requires_imac) return no('yêu cầu cần iMac');
  if (row.owner_hold) return no('chủ dự án đang giữ yêu cầu');
  if (row.waiting_on) return no(`yêu cầu đang chờ ${row.waiting_on}`);
  if (row.owner_only === 1) return no('sơ duyệt ghi chỉ chủ dự án quyết');
  if (row.priority === 'urgent') return no('yêu cầu khẩn cấp: phiên dự án triển khai');
  if (row.router_risky) return no('bộ định tuyến mô hình đánh dấu việc rủi ro');
  const risk = riskOf({ title: row.title, description: row.description, type: row.type, severity: row.severity, paths: row.files, rule_tier: 'standard' });
  if (risk.risky) return no(`việc rủi ro (${risk.hits.slice(0, 3).join(', ')})`);
  return { ok: true };
}

export type DeployOutcome = 'ok' | 'refused' | 'rolled_back' | 'downtime' | 'timeout' | 'failed';

/** The bluegreen exit contract: 0 ok, 1 refused before any change, 2 rolled back, 3 downtime; only 0 goes on. */
export function exitOutcome(exit: number | null, timedOut = false): { outcome: DeployOutcome; text: string } {
  if (timedOut || exit === null) return { outcome: 'timeout', text: 'cổng triển khai quá thời gian, bị dừng' };
  if (exit === 0) return { outcome: 'ok', text: 'triển khai xong (exit 0)' };
  if (exit === 1) return { outcome: 'refused', text: 'cổng từ chối trước khi đổi gì (exit 1)' };
  if (exit === 2) return { outcome: 'rolled_back', text: 'bản mới lỗi, đã quay về bản cũ (exit 2)' };
  if (exit === 3) return { outcome: 'downtime', text: 'có thời gian ngừng dịch vụ, cần người xem ngay (exit 3)' };
  return { outcome: 'failed', text: `cổng triển khai lỗi (exit ${exit})` };
}

/** Whether the version body names the merge: a hex token of 7+ chars that is a prefix of the SHA or has it as prefix. */
export function versionMatches(body: string, sha: string): boolean {
  const want = sha.trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(want)) return false;
  for (const token of body.toLowerCase().match(/[0-9a-f]{7,40}/g) ?? []) {
    if (want.startsWith(token) || token.startsWith(want)) return true;
  }
  return false;
}

/** The forms of the merge SHA a ship job may show unmasked (RT-1621): the full SHA and the short forms its lines use. */
export function publicShaForms(sha: string): string[] {
  const full = sha.trim().toLowerCase();
  if (/^[0-9a-f]{40}$/.test(full)) return [full, full.slice(0, 12), full.slice(0, 9), full.slice(0, 7)];
  return /^[0-9a-f]{7,39}$/.test(full) ? [full] : [];
}

/** Words a "the version URL returns the merge commit" criterion may use beside the URL and the SHA; any other word = more asked. */
const VERSION_WORDS = new Set([
  'get', 'returns', 'return', 'returned', 'shows', 'show', 'reports', 'report', 'contains', 'contain', 'includes', 'include',
  'lists', 'equals', 'matches', 'match', 'is', 'the', 'a', 'with', 'of', 'its', 'field', 'json', 'body', 'response', 'http',
  '200', 'ok', 'status', 'endpoint', 'url', 'version', 'merge', 'merged', 'commit', 'sha', 'hash', 'git', 'full', 'short',
  '40', 'hex', 'new', 'running', 'deployed', 'live', 'on', 'production', 'prod',
  'trả', 'về', 'hiện', 'ra', 'báo', 'có', 'chứa', 'đúng', 'là', 'của', 'bằng', 'mã', 'phiên', 'bản', 'mới', 'đang', 'chạy',
  'đã', 'triển', 'khai', 'trên', 'sản', 'phẩm', 'với', 'trường', 'khớp',
].map((w) => w.normalize('NFC')));
const LIST_MARK = /^\s*(?:[-*•]|\d+[.)])\s*/;

/** The request's acceptance criteria, one per non-empty line, list marks dropped. */
export function criteriaLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.replace(LIST_MARK, '').trim()).filter(Boolean);
}

/**
 * Pure (RT-1621): whether a criterion asks only that the project's version URL (or its path) returns the merge commit,
 * so `versionMatches()` settles it without an AI call. Strict: it must name the URL or its path and a commit (the word,
 * or a hex token of the merge SHA); every hex token must be the merge SHA; any other word leaves it to the verify pass.
 */
export function isVersionCriterion(criterion: string, versionUrl: string, sha: string): boolean {
  const want = sha.trim().toLowerCase();
  let path: string;
  try { path = new URL(versionUrl).pathname.replace(/\/+$/, '').toLowerCase(); } catch { return false; }
  let text = criterion.normalize('NFC').toLowerCase().replace(LIST_MARK, '');
  if (text.length > 300 || !/^[0-9a-f]{7,40}$/.test(want)) return false;
  const url = versionUrl.replace(/\/+$/, '').toLowerCase();
  if (!text.includes(url) && !(path.length > 1 && text.includes(path))) return false;
  text = text.split(url).join(' ');
  if (path.length > 1) text = text.split(path).join(' ');
  const hex = text.match(/\b[0-9a-f]{7,40}\b/g) ?? [];
  if (hex.some((token) => !(want.startsWith(token) || token.startsWith(want)))) return false;
  text = text.replace(/\b[0-9a-f]{7,40}\b/g, ' ');
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!hex.length && !words.some((w) => w === 'commit' || w === 'sha')) return false;
  return words.every((w) => VERSION_WORDS.has(w));
}

/** The merge SHA from a hub_code_merged event detail (JSON sha/merge_sha, or a bare 40-hex) or the code job's comment. */
export function mergeShaOf(text: string): string {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    for (const key of ['merge_sha', 'sha']) {
      const v = typeof parsed?.[key] === 'string' ? (parsed[key] as string).toLowerCase() : '';
      if (/^[0-9a-f]{7,40}$/.test(v)) return v;
    }
  } catch { /* not JSON: read as text below */ }
  const full = /\b[0-9a-f]{40}\b/i.exec(text);
  if (full) return full[0].toLowerCase();
  const short = /merge commit ([0-9a-f]{7,40})\b/i.exec(text);
  return short?.[1] ? short[1].toLowerCase() : '';
}

/** Deploy output with every kit value and every secret-looking string masked. */
export const maskSecrets = (text: string, values: readonly string[]): string => redact(text, values.filter((v) => v.length >= 6));

export interface TestCounts { passed: number; failed: number }

/** Counts of the last test summary in the output (vitest, jest, dotnet); null when it prints none. */
export function parseTestCounts(output: string): TestCounts | null {
  let found: TestCounts | null = null;
  const num = (s: string | undefined): number => Number(s ?? 0);
  for (const m of output.matchAll(/^\s*Tests\s{2,}(?:(\d+) failed\s*\|\s*)?(\d+) passed/gm)) found = { passed: num(m[2]), failed: num(m[1]) };
  for (const m of output.matchAll(/^\s*Tests:\s+(?:(\d+) failed,\s*)?(?:\d+ skipped,\s*)?(\d+) passed/gm)) found = { passed: num(m[2]), failed: num(m[1]) };
  for (const m of output.matchAll(/Failed:\s+(\d+),\s+Passed:\s+(\d+)/g)) found = { passed: num(m[2]), failed: num(m[1]) };
  return found;
}

export interface VerifyLines {
  /** Numbered "N. criterion: where -> what seen" lines of what the hub checked on the running product. */
  verification: string;
  /** What a person still has to check (partner org) or what ADR 0167 self-accept decides; '' = nothing. */
  partnerCheck: string;
  /** Lines that stop the delivery: a criterion not met, or one the hub should have checked and did not. */
  blockers: string[];
}

const one = (text: string, max: number): string => text.replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Pure: the numbered verification of a verify verdict. `deployLine` (where the merge was seen running) comes first.
 * met = checked line; not_met or a team-checkable line left unchecked = blocker; a line only the partner, the owner or
 * an outside party can confirm goes to partner_check, where ADR 0167 self-accept or the partner settles it.
 */
export function verifyLines(verdict: AcceptVerdict, deployLine: string): VerifyLines {
  const checked: string[] = [];
  const open: string[] = [];
  const blockers: string[] = [];
  verdict.criteria.forEach((c, i) => {
    const n = i + 1;
    const criterion = one(c.criterion, 200);
    if (c.status === 'met' && c.evidence.trim()) checked.push(`${n}. ${criterion}: ${one(c.evidence, 400)}`);
    else if (c.status === 'not_met') blockers.push(`${n}. ${criterion}: chưa đạt (${one(c.evidence || c.needed, 300)})`);
    else if (c.status === 'met' || c.provider === 'team') blockers.push(`${n}. ${criterion}: hub chưa kiểm được (${one(c.needed || c.evidence || 'không có bằng chứng', 300)})`);
    else {
      checked.push(`${n}. ${criterion}: chưa kiểm được trên sản phẩm chạy -> chuyển sang phần kiểm tra còn lại.`);
      open.push(`${n}. ${criterion}: ${one(c.needed || c.evidence || 'cần người có thiết bị hoặc dữ liệu thật xác nhận', 300)}`);
    }
  });
  if (!verdict.criteria.length) blockers.push('Không đọc được tiêu chí nghiệm thu nào từ lượt kiểm tra.');
  return { verification: [one(deployLine, 500), ...checked].join('\n').slice(0, 5000), partnerCheck: open.join('\n').slice(0, 5000), blockers };
}
