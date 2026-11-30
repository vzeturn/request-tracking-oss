import type { Env } from '../env';
import { AI_BLOCKED_TOOLS, allowedToolNames } from '../ai/opsAgent';
import { requestCode } from '../shared';
import { KEYRING_PROJECT } from './capabilityAutoSupply';
import { effectiveKit } from './cloudPass';
import { redact } from './evidence';
import { McpSession, type McpTool } from './mcpClient';
import {
  classifyTool, getProjectOps, handoverProject, hasWriteWord, loadOpsChannel, type OpsChannel, type ProjectOps, type ToolPolicy,
} from './opsChannel';
import { opsTransport } from './opsTransport';
import { act, addComment } from './workflow';
import { beginRun, claimForHub, easyCtx, endRun, logHubWork, releaseHub, vnTime, type EasyState } from './hubEasyRuns';

/**
 * Grants (RT-1512, ADR 0160): a "Cấp cho trợ lý AI: ..." request filed by raiseGap lists what an AI assistant lacked,
 * one "- item" per line. The hub settles it by itself, with no model call, when every item is one of:
 *  - a tool of the project's own console, named in the item, that only reads (its name has a read word and no write
 *    word, or the console marks it readOnlyHint), is not blocked, not a declared write and not AI_BLOCKED_TOOLS: it is
 *    added to the project's read_tools through the audited handover (version bump, ops_handover event);
 *  - a GitHub/repository read: met when the hub already holds GH_TOKEN in the keyring kit (RT-1498/1503).
 * An item asking for unmasked personal data, a key, a password or write access, or naming no console tool, is left to
 * the project session: the hub applies what it could, writes one internal note and releases the request. Partner text
 * never widens this: only names the console itself lists are ever granted, and only read tools.
 */

export interface GrantItem { text: string; tools: string[]; repo: boolean; refused: boolean }
export interface ItemResolution { item: GrantItem; grant: string[]; already: string[]; ok: boolean; note: string }

const IDENT = /\b[A-Za-z][A-Za-z0-9]*(?:[_.][A-Za-z0-9]+)+\b/g;
const REPO = /github|kho mã|read_repo|\brepo\b/i;
const REFUSE = /không che|bỏ che|unmask|mật khẩu|password|secret|khoá bí mật|khóa bí mật|quyền ghi|write access/i;

type Row = Record<string, unknown>;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The "- item" lines raiseGap writes after "vì thiếu:"; [] when the description has no such list. */
export function grantItems(description: string): GrantItem[] {
  const head = /vì thiếu:[ \t]*\r?\n/.exec(description);
  if (!head) return [];
  const items: GrantItem[] = [];
  for (const line of description.slice(head.index + head[0].length).split(/\r?\n/)) {
    if (!line.startsWith('- ')) break;
    const text = line.slice(2).trim();
    if (!text) continue;
    const tools = [...new Set([...text.matchAll(IDENT)].map((m) => m[0].replace(/\./g, '_').toLowerCase()))];
    items.push({ text, tools, repo: REPO.test(text), refused: REFUSE.test(text) });
  }
  return items.slice(0, 10);
}

/** The request the grant unblocks ("Yêu cầu RT-1400 đang bị chặn"). */
export function blockedRequestOf(description: string): number | null {
  const match = /Yêu cầu RT-(\d{1,9}) đang bị chặn/.exec(description);
  return match ? Number(match[1]) : null;
}

const readOnlyHint = (tool: McpTool): boolean => {
  const notes = (tool as { annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown } }).annotations;
  return notes?.readOnlyHint === true && notes.destructiveHint !== true;
};

/** Pure: what the hub may grant for each item, given the console's tools, the stored policy and the GitHub token. */
export function resolveItems(items: GrantItem[], listed: ReadonlyMap<string, McpTool>, policy: ToolPolicy, hasGithub: boolean): ItemResolution[] {
  return items.map((item): ItemResolution => {
    const no = (note: string): ItemResolution => ({ item, grant: [], already: [], ok: false, note });
    if (item.refused) return no('cần dữ liệu không che, khoá, mật khẩu hoặc quyền ghi: hub không tự cấp');
    if (item.repo) {
      return hasGithub
        ? { item, grant: [], already: [], ok: true, note: 'hub đã có token GitHub (kit dùng chung), trợ lý nghiệm thu đọc được kho mã bằng read_repo_evidence và read_repo_changes' }
        : no('hub chưa có token GitHub');
    }
    const grant: string[] = [];
    const already: string[] = [];
    const refused: string[] = [];
    for (const name of item.tools) {
      const tool = listed.get(name);
      if (!tool) continue;
      // Never a blocked, a write or an AI-blocked tool, whatever its name or hint says.
      if (classifyTool(policy, name) === 'blocked' || AI_BLOCKED_TOOLS.includes(name) || policy.write_tools.includes(name)) {
        refused.push(name);
        continue;
      }
      if (policy.read_tools.includes(name)) {
        already.push(name);
        continue;
      }
      // A new tool: its name must read (a write word wins), or the console must mark it read-only and not destructive.
      const guess = classifyTool({ ...policy, read_tools: [], full_access: true }, name);
      if (!hasWriteWord(name) && (guess === 'read' || readOnlyHint(tool))) grant.push(name);
      else refused.push(name);
    }
    if (grant.length > 0 || already.length > 0) {
      const parts = [grant.length ? `cấp công cụ đọc ${grant.join(', ')}` : '', already.length ? `đã có ${already.join(', ')}` : ''].filter(Boolean);
      return { item, grant, already, ok: true, note: parts.join('; ') };
    }
    if (refused.length > 0) return no(`${refused.join(', ')} là công cụ ghi hoặc bị chặn: hub không tự cấp`);
    return no(item.tools.length ? `bảng quản trị không có công cụ ${item.tools.join(', ')}` : 'không nêu tên một công cụ của bảng quản trị');
  });
}

async function hubHasGithub(env: Env): Promise<boolean> {
  try {
    return Boolean((await effectiveKit(env, KEYRING_PROJECT)).GH_TOKEN);
  } catch (error) {
    // Read as "no token": the item is then left to the project session, which sees this log line.
    console.error(JSON.stringify({ event: 'hub_easy_kit_failed', error: String(error).slice(0, 300) }));
    return false;
  }
}

/** Every tool the console lists (names only matter here); the error never carries the key. */
async function consoleTools(env: Env, channel: OpsChannel): Promise<Map<string, McpTool>> {
  const transport = channel.transport ?? opsTransport(env, channel.projectId);
  const session = new McpSession(channel.mcpUrl, channel.token, transport.fetch);
  try {
    await session.open();
    return new Map((await session.tools()).map((tool) => [tool.name, tool]));
  } catch (error) {
    throw new Error(`ops console unreachable through ${transport.binding ?? 'fetch'}: ${redact(String(error), [channel.token]).slice(0, 300)}`);
  }
}

/** Settles one grant request; returns the audit state it ended in. */
export async function settleGrant(env: Env, row: Row, now: number): Promise<EasyState> {
  const id = Number(row.id);
  const project = String(row.project_id);
  const at = new Date(now).toISOString();
  const runId = await beginRun(env, id, 'grant', '', at);
  if (runId === null) return 'skipped';
  if (!(await claimForHub(env, id, now))) {
    await endRun(env, runId, 'skipped', 'claimed by someone else');
    return 'skipped';
  }
  const ctx = easyCtx(env);
  const description = String(row.description ?? '');
  const handOff = async (reason: string, body: string, detail = ''): Promise<EasyState> => {
    await addComment(ctx, id, { body: clip(body, 4900), internal: true });
    await releaseHub(env, id);
    await endRun(env, runId, 'handed_off', reason, detail);
    return 'handed_off';
  };
  let started = false;
  try {
    const items = grantItems(description);
    if (items.length === 0) return await handOff('no item list', 'Hub chưa tự cấp được: mô tả không có danh sách "- mục" cần cấp. Để phiên dự án xử lý.');
    const channel = await loadOpsChannel(env, project);
    if (!channel) return await handOff('no ops channel', 'Hub chưa tự cấp được: dự án chưa bàn giao kênh vận hành. Để phiên dự án xử lý.');
    const listed = await consoleTools(env, channel);
    const ops = (await getProjectOps(ctx, project)) as ProjectOps;
    const resolved = resolveItems(items, listed, ops.policy, await hubHasGithub(env));
    const grants = [...new Set(resolved.flatMap((r) => r.grant))];
    let version = ops.version;
    let readable = [...allowedToolNames({ ...ops.policy, read_only: true, full_access: false, owner_mode: false })];
    if (grants.length > 0) {
      const saved = await handoverProject(ctx, {
        project_id: project, read_tools: [...new Set([...ops.policy.read_tools, ...grants])],
        changes: `${requestCode(id)}: hub tự cấp công cụ đọc ${grants.join(', ')} cho trợ lý AI (RT-1512).`,
      });
      version = saved.version;
      const visible = allowedToolNames({ ...saved.policy, read_only: true, full_access: false, owner_mode: false });
      const lost = grants.filter((name) => !visible.has(name));
      if (lost.length > 0) throw new Error(`granted tools not readable after the handover: ${lost.join(', ')}`);
      readable = [...visible];
    }
    const blocked = blockedRequestOf(description);
    if (blocked !== null && resolved.some((r) => r.ok)) await beginRun(env, blocked, 'accept_rerun', `after_grant:${id}`, at, 'queued');
    const lines = resolved.map((r, i) => `${i + 1}) ${clip(r.item.text, 200)}: ${r.ok ? 'xong' : 'chưa'} (${r.note})`);
    const done = resolved.filter((r) => r.ok).length;
    if (done < resolved.length) {
      return await handOff(`${done}/${resolved.length} items`, [
        `Hub tự xử lý được ${done}/${resolved.length} mục${grants.length ? ` (đã cấp ${grants.join(', ')}, bàn giao phiên bản ${version})` : ''}:`,
        ...lines, 'Phần còn lại để phiên dự án xử lý.',
      ].join('\n'), lines.join('\n'));
    }
    const code = blocked !== null ? requestCode(blocked) : 'Yêu cầu bị chặn';
    const named = [...new Set(resolved.flatMap((r) => [...r.grant, ...r.already]))];
    const repo = resolved.some((r) => r.item.repo);
    // The work log first: an approved request takes it, and the gap between start and deliver stays as short as it can.
    await logHubWork(ctx, id, project, `Hub tự xử lý yêu cầu cấp cho trợ lý AI (RT-1512): ${grants.join(', ') || 'không cần cấp thêm'}.`);
    await act(ctx, id, 'start', {});
    started = true;
    await act(ctx, id, 'deliver', {
      solution: clip(`Hub tự xử lý, không sửa mã:\n${lines.join('\n')}${grants.length ? `\nCấp qua bàn giao vận hành phiên bản ${version} (chỉ thêm công cụ đọc, câu trả lời vẫn được che khoá và dữ liệu cá nhân).` : ''}`, 4000),
      result: clip(`Trợ lý AI của hub dùng được: ${[...named, ...(repo ? ['đọc kho mã'] : [])].join(', ')}. ${code} được xếp kiểm tra nghiệm thu lại.`, 4000),
      verification: clip([
        `1. Nơi kiểm tra: kênh vận hành của dự án ${project} lúc ${vnTime(at)}. Bảng quản trị liệt kê ${listed.size} công cụ, có ${named.join(', ') || '(không cần công cụ mới)'}; chính sách công cụ phiên bản ${version} cho trợ lý nghiệm thu đọc: ${clip(readable.join(', '), 600) || '(không có)'}.${repo ? ' Kho mã: hub có token GitHub trong kit dùng chung (không in giá trị).' : ''}`,
        `2. ${code}: hub đã xếp kiểm tra nghiệm thu lại (hub_easy_runs accept_rerun), chạy ở lượt cron kế tiếp; yêu cầu này không còn mục nào thiếu công cụ.`,
      ].join('\n'), 4900),
      no_tests_reason: 'Không sửa mã: chỉ cấp công cụ đọc qua bàn giao vận hành của dự án.',
      no_tasks_reason: 'Việc một bước do hub tự làm: cấp công cụ đọc, không chia nhiệm vụ.',
      no_screenshot_reason: 'Không đổi giao diện: chỉ đổi chính sách công cụ của kênh vận hành.',
    });
    await releaseHub(env, id);
    await endRun(env, runId, 'done', grants.length ? `granted ${grants.join(', ')}` : 'already met', lines.join('\n'));
    return 'done';
  } catch (error) {
    const text = String(error).slice(0, 300);
    console.error(JSON.stringify({ event: 'hub_easy_grant_failed', request: requestCode(id), error: text }));
    try {
      await addComment(ctx, id, { body: `Hub chưa tự cấp được (${text})${started ? '; yêu cầu đã bắt đầu' : ''}. Để phiên dự án xử lý.`, internal: true });
    } catch (noted) {
      console.error(JSON.stringify({ event: 'hub_easy_note_failed', request: requestCode(id), error: String(noted).slice(0, 300) }));
    }
    await releaseHub(env, id);
    await endRun(env, runId, 'failed', text);
    return 'failed';
  }
}
