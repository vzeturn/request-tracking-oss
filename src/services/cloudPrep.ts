import type { Env } from '../env';
import { supplyFromKits } from './capabilityAutoSupply';
import { IMAC_MACHINE } from './fleet';
import { cloudOff } from './cloudOff';
import { effectiveKitNames } from './sharedKits';

/**
 * RT-1072 (owner 2026-11-24): only work that truly needs the physical machine goes to the iMac. Everything else the hub
 * and the cloud settle themselves (request_capability, request_imac_access without physical, request_upgrade). Each
 * request also carries a "chuẩn bị cho cloud" part (keys, permissions, data, tools, repo, install command) shown in
 * get_request and in the cloud brief; the hub supplies what the kit lacks before a session is handed the request.
 */

/** A real machine: macOS/Xcode/iOS simulator, on-site hotel devices or LAN, a sign-in bound to the owner's own device. */
const PHYSICAL = [
  /\b(macos|xcode|xcodebuild|ios simulator|simulator ios|ios|testflight|iphone|ipad|app store connect)\b/i,
  /(mạng\s+lan\s+(nội bộ\s+)?(của|tại|ở)?\s*khách sạn|thiết bị\s+(tại|ở)\s+khách sạn|máy\s+(pos|quẹt thẻ|chấm công)\s+(tại|ở)\s+khách sạn|on-?site\s+(device|hotel))/i,
  /(đăng nhập|xác thực|2fa|passkey|touch id)[^.\n]{0,40}(thiết bị|điện thoại)\s+(của\s+)?(owner|chủ dự án)/i,
  /(thiết bị|điện thoại)\s+(của\s+)?(owner|chủ dự án)[^.\n]{0,40}(đăng nhập|xác thực|2fa|passkey)/i,
];

/** True when the text names work only a real machine can do. */
export function needsPhysicalMachine(...texts: Array<string | null | undefined>): boolean {
  const text = texts.filter(Boolean).join('\n');
  return PHYSICAL.some((re) => re.test(text));
}

const KEY_NAME = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN|SECRET|DSN)(?:_[A-Z0-9]+)*\b/g;
const TOOLS: Array<[RegExp, string]> = [
  [/\bwin-run|windows[- ]only|\.net\b|sql server/i, 'win-run (Windows) / CLOUD_TEST_SQL_* qua fly proxy'],
  [/\bplaywright|e2e\b/i, 'Playwright (cài sẵn trên cloud)'],
  [/\b(docker|testcontainers?|dockerd)\b/i, 'Docker qua rt-docker-host: docker-host.sh up (DOCKER_TUNNEL_* trong kit, RT-1042)'],
  [/\bfly(ctl)?\b|deploy/i, 'flyctl + FLY_API_TOKEN_<APP> của dự án'],
  [/\bcloudflare|wrangler|d1\b/i, 'wrangler + CLOUDFLARE_API_TOKEN'],
  [/\bsentry\b/i, 'SENTRY_AUTH_TOKEN'],
];
const INSTALL: Record<string, string> = {
  node: 'pnpm install --frozen-lockfile', dotnet: 'dotnet restore', go: 'go mod download', python: 'pip install -r requirements.txt',
};

export interface CloudPrep {
  repo: string; install: string; keys: string[]; permissions: string[]; data: string[]; tools: string[];
  /** Keys named by the request that the project's kit does not hold yet; the hub supplies them before dispatch. */
  missing: string[];
}
interface PrepRow { title?: unknown; description?: unknown; expected_behavior?: unknown; acceptance_criteria?: unknown; location?: unknown; affected_scope?: unknown }

const text = (row: PrepRow): string => [row.title, row.description, row.expected_behavior, row.acceptance_criteria, row.location, row.affected_scope]
  .filter((v): v is string => typeof v === 'string' && v !== '').join('\n');

/** The keys, permissions, data, tools, repo and install command a cloud session needs; `kit` is the project's key names. */
export function deriveCloudPrep(row: PrepRow, project: { github: string; toolchain: string }, kit: string[]): CloudPrep {
  const body = text(row);
  const keys = [...new Set(body.match(KEY_NAME) ?? [])].slice(0, 20);
  const permissions = [...new Set(body.match(/(?:quyền|permission|role)\s+[\w:./-]{3,40}/gi) ?? [])].slice(0, 6);
  const data = [...new Set(body.match(/(?:bảng|table|dữ liệu|dataset|file)\s+[\w./-]{3,40}/gi) ?? [])].slice(0, 6);
  const tools = TOOLS.filter(([re]) => re.test(body)).map(([, name]) => name);
  return {
    repo: project.github, install: INSTALL[project.toolchain] ?? '', keys, permissions, data, tools,
    missing: keys.filter((name) => !kit.includes(name)),
  };
}

/** The "chuẩn bị cho cloud" lines shown in get_request and the cloud brief. */
export function prepText(prep: CloudPrep, supplied: string[] = []): string {
  const line = (label: string, items: string[]): string => `- ${label}: ${items.length ? items.join('; ') : 'không cần thêm'}`;
  return ['Chuẩn bị cho cloud (hub dựng khi duyệt):',
    `- Repo: ${prep.repo || 'chưa gắn'}${prep.install ? `; cài: ${prep.install}` : ''}`,
    line('Khoá', prep.keys.map((k) => (prep.missing.includes(k) && !supplied.includes(k) ? `${k} (CHƯA có trong kit: request_capability)` : k))),
    line('Quyền', prep.permissions), line('Dữ liệu', prep.data), line('Công cụ', prep.tools),
    ...(supplied.length ? [`- Hub đã cấp trước vào kit: ${supplied.join(', ')}`] : []),
  ].join('\n');
}

async function kitNamesOf(env: Env, projectId: string): Promise<string[]> {
  try {
    return await effectiveKitNames(env, projectId); // own names plus the shared scopes (RT-1304)
  } catch (error) {
    console.warn(JSON.stringify({ event: 'cloud_prep_kit_unreadable', project: projectId, error: String(error) }));
    return [];
  }
}

/**
 * Builds the prep of one request and supplies the missing keys from the other kits before the session is handed it.
 * A failed supply is logged and left in `missing`; the session then asks with request_capability.
 */
export async function prepareForCloud(
  env: Env, row: PrepRow & { project_id?: unknown }, project: { github: string; toolchain: string },
): Promise<{ prep: CloudPrep; supplied: string[] }> {
  const projectId = String(row.project_id ?? '');
  const prep = deriveCloudPrep(row, project, await kitNamesOf(env, projectId));
  let supplied: string[] = [];
  // Names come from partner text: only keys named for this project (NAME_<PROJECT>) are supplied automatically.
  const suffix = `_${projectId.toUpperCase().replace(/-/g, '_')}`;
  const own = prep.missing.filter((name) => name.endsWith(suffix));
  if (own.length && projectId) {
    try {
      supplied = Object.keys(await supplyFromKits(env, projectId, own));
    } catch (error) {
      console.warn(JSON.stringify({ event: 'cloud_prep_supply_failed', project: projectId, error: String(error) }));
    }
  }
  return { prep: { ...prep, missing: prep.missing.filter((k) => !supplied.includes(k)) }, supplied };
}

/** The "chuẩn bị cho cloud" text of one request row, as get_request shows it ('' when the project is unknown). */
export async function cloudPrepText(env: Env, row: PrepRow & { project_id?: unknown }): Promise<string> {
  const projectId = String(row.project_id ?? '');
  const project = await env.DB.prepare('SELECT github, toolchain FROM projects WHERE id = ?').bind(projectId).first<{ github: string; toolchain: string }>();
  return project ? prepText(deriveCloudPrep(row, project, await kitNamesOf(env, projectId))) : '';
}

const ACTOR = 'AI hub';
/**
 * Review of the open requests marked "bắt buộc iMac": a mark whose text names no physical work comes off, with an event
 * saying why. Left alone: a mark a person set by hand, grants (decided by their own physical flag), Fable work given to
 * the iMac (imac_pref = 5, RT-1301: fableImac.ts decides those) and a request the iMac holds right now.
 */
export async function releaseNonPhysicalMarks(env: Env, at: string): Promise<number[]> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.title, r.description, r.expected_behavior, r.acceptance_criteria, r.location, r.affected_scope,
            COALESCE(r.waiting_note, '') AS waiting_note, COALESCE(r.handoff_note, '') AS handoff_note,
            COALESCE((SELECT e.detail FROM events e WHERE e.request_id = r.id AND e.kind = 'decision' ORDER BY e.created_at DESC, e.id DESC LIMIT 1), '') AS decision
       FROM requests r
      WHERE r.status IN ('approved', 'in_progress') AND r.requires_imac = 1 AND r.imac_pref NOT IN (2, 4, 5, 6)
        AND COALESCE(r.origin, '') NOT IN ('ai_grant')
        AND NOT (r.claimed_by = ?1 AND r.claim_until > ?2)
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.request_id = r.id AND e.kind = 'content_edited'
              AND e.detail = 'requires_imac:on' AND e.actor_kind <> 'agent')
      LIMIT 200`,
  ).bind(IMAC_MACHINE, at).all<Record<string, string>>();
  const ids = results.filter((r) => !needsPhysicalMachine(r.title, r.description, r.expected_behavior, r.acceptance_criteria, r.location, r.affected_scope, r.waiting_note, r.handoff_note, r.decision))
    .map((r) => Number(r.id));
  if (ids.length === 0) return [];
  const taker = (await cloudOff(env, Date.parse(at))) ? 'máy nhận như việc thường (cloud đang tắt, RT-1312)' : 'cloud làm';
  await env.DB.batch(ids.flatMap((id) => [
    env.DB.prepare('UPDATE requests SET requires_imac = 0, imac_pref = 0, updated_at = ?2, waiting_note = CASE WHEN waiting_note LIKE \'[cần iMac]%\' THEN \'\' ELSE waiting_note END WHERE id = ?1 AND requires_imac = 1').bind(id, at),
    env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, ?, 'agent', 'imac_mark_removed', ?, ?)")
      .bind(id, ACTOR, `Không có việc cần máy thật (macOS/Xcode, thiết bị hoặc LAN tại khách sạn, đăng nhập bằng thiết bị owner): gỡ bắt buộc iMac, ${taker}; thiếu khoá/quyền/công cụ thì hub cấp (RT-1072)`, at),
  ]));
  console.log(JSON.stringify({ event: 'imac_mark_removed', ids }));
  return ids;
}
