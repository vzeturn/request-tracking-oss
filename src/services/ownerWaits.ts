import type { Ctx } from './context';
import { loadTuning } from './dispatchTuning';
import { setWaiting } from './workflow';
import { supplyFromKits } from './capabilityAutoSupply';
import { needsPhysicalMachine } from './cloudPrep';
import { flyAppOf, type Fetcher } from './flyMint';

/**
 * Owner waits the AI hub answers itself (RT-0712 owner mode, ADR 0109; standing since RT-0937, ADR 0120): a request
 * parked on the owner for a decision within the AI's authority is answered the way the owner would.
 * The recommended option (marked "Recommended"/"Khuyến nghị", else the first one, which is the proposal by convention)
 * is taken; a wait without options is released with the order to decide by best practice. Waits that touch what owner
 * mode keeps (real money, law and contracts, customer-data deletion, every password, secrets) stay with the owner.
 */
export const KEPT = /(tiền thật|thanh toán thật|mua |nâng gói|trả phí|chi phí mới|vượt trần|pháp lý|hợp đồng|đối ngoại|nhân danh|xoá dữ liệu|xóa dữ liệu|không có bản sao lưu|mật khẩu|password|owner_hold|giữ chặn)/i;
// An option that says the owner already did something ("Đã gỡ dịch vụ cũ, kiểm tra lại") is a claim about the real world
// the hub cannot make: answering it only wakes a cold session that finds nothing changed (RT-0784, measured churn).
export const DONE_CLAIM = /^\s*(đã|xong|done|completed|finished)(?![\p{L}])/iu;
const RECOMMENDED = /(recommended|khuyến nghị|đề xuất)/i;
/**
 * A step a person has to do in the real world (on site, on a device, with their own hands): no AI decision replaces it
 * (RT-0937). Kept with the owner, like KEPT.
 */
export const PHYSICAL = /(người (thật|tại|ở)|tại chỗ|tại quán|tại khách sạn|tại site|on[- ]site|vào máy|bật máy|khởi động lại máy|cắm |rút |thiết bị thật|máy (của )?khách|máy sr|máy chủ khách|remote desktop|ultraview|teamviewer|anydesk|đăng nhập bằng (thiết bị|điện thoại) của|điện thoại của (anh|owner|chủ)|quét mã|otp gửi về|touch id)/i;
/** Whether the work is done is the owner's (and the requester's) call, never the hub's (RT-0793). */
export const ACCEPTANCE = /(nghiệm thu|chấp nhận bàn giao|accept delivery)/i;
/** Text that keeps a wait with the owner whatever the options say. */
export const ownerOnly = (text: string): boolean => KEPT.test(text) || PHYSICAL.test(text) || ACCEPTANCE.test(text);

export interface OwnerWait { id: number; waiting_note: string | null; waiting_options: string | null; owner_hold: number | null }

export function pickOwnerAnswer(row: OwnerWait): { release: boolean; choice: string } {
  if (Number(row.owner_hold ?? 0) === 1) return { release: false, choice: '' };
  let options: string[] = [];
  try { options = JSON.parse(row.waiting_options || '[]') as string[]; } catch { options = []; }
  if (ownerOnly(`${row.waiting_note ?? ''} ${options.join(' ')}`)) return { release: false, choice: '' };
  const choice = options.find((o) => RECOMMENDED.test(o)) ?? options[0] ?? '';
  if (DONE_CLAIM.test(choice)) return { release: false, choice: '' };
  return { release: true, choice };
}

/**
 * RT-0793 (owner 2026-11-23): only the owner decides whether work is done (ACCEPTANCE, DONE_CLAIM stay with the owner).
 * RT-0937 (owner 2026-11-24): every other decision within the AI's authority is answered, owner mode or not, while the
 * setting dispatch_tuning.owner_wait_auto_answer is on. Access is granted by the hub itself (ACCESS waits), and a step
 * the cloud cannot run (signing, the owner's login) goes to the iMac instead of the owner (IMAC_STEP).
 */
export const ACCESS = /(cấp quyền|quyền (đọc|ghi|truy cập)|thiếu quyền|xin quyền|grant|access|permission|token|khoá|khóa|\bkey\b|\bkit\b|secret|\blogs?\b|\bd1\b|wrangler|step-up|xác nhận một chạm|chặn dùng)/i;
export const IMAC_STEP = /(owner\/imac|imac chạy|cần imac|máy imac|ký (bằng )?seed|seed ký|ký production|rel\.sh|bộ phân loại an toàn)/i;
/**
 * RT-1048: the old cap (3 answers per request per 3 hours) sent work back to the owner whenever a request legitimately
 * needed several decisions. The loop guard is now by content: the same question (same fingerprint) answered
 * LOOP_REPEATS times inside LOOP_WINDOW_MS means the answer did not help, so the owner looks at that question; any
 * other question is answered however many came before.
 */
export const LOOP_REPEATS = 2;
export const LOOP_WINDOW_MS = 24 * 3600_000;

/** A stable fingerprint of a wait's wording: letters only, lower case, first 160 characters (numbers and times vary between repeats). */
export const waitFingerprint = (text: string): string => text.toLowerCase().replace(/[^\p{L}]+/gu, ' ').trim().slice(0, 160);

/** What owner mode does with an access wait: grant it (and say how), or hand an iMac-only step to the iMac. */
export function pickAccessAnswer(row: OwnerWait): { release: boolean; choice: string; imac: boolean } {
  const text = `${row.waiting_note ?? ''}`;
  if (!ACCESS.test(text) && !IMAC_STEP.test(text)) return { release: false, choice: '', imac: false };
  const picked = pickOwnerAnswer(row);
  if (!picked.release) {
    // RT-1068 (owner 24/11): "Đã cấp khoá/token…" on an access wait is the grant itself, not a claim that work is done.
    // The hub does the grant (it re-supplies the request's keys) and hands the request back without picking that option.
    if (Number(row.owner_hold ?? 0) === 1 || IMAC_STEP.test(text) || ownerOnly(`${text} ${optionsOf(row).join(' ')}`)) {
      return { release: false, choice: '', imac: false };
    }
    return { release: true, choice: '', imac: false };
  }
  // RT-1072: the iMac gets the step only when it is physical work; a key, a role or a signing step is the hub's to grant.
  return { ...picked, imac: IMAC_STEP.test(text) && needsPhysicalMachine(text) };
}

function optionsOf(row: OwnerWait): string[] {
  try { return JSON.parse(row.waiting_options || '[]') as string[]; } catch { return []; }
}

/** "token Fly của shop-api-cloudtest" / "FLY_API_TOKEN_X" in a wait: the kit names it asks for (RT-1068). */
export function keyNamesIn(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9_]{3,63}\b/g)) if (flyAppOf(match[0])) names.add(match[0]);
  for (const match of text.matchAll(/\bfly\b[^.\n]{0,40}?\b(?:của|cho|app)\s+([a-z0-9][a-z0-9-]{1,62})/gi)) {
    names.add(`FLY_API_TOKEN_${match[1]!.toUpperCase().replace(/-/g, '_')}`);
  }
  return [...names];
}

/**
 * The keys an access wait is about, supplied again by the hub (RT-1068): every secret the request asked for with
 * request_capability, whatever became of that need (a "supplied" value may since have been revoked), plus the Fly
 * tokens the wait names. A Fly token is minted fresh. Returns name -> source; never a value.
 */
export async function resupplyKeys(ctx: Ctx, row: OwnerWait, fetcher: Fetcher = fetch): Promise<Record<string, string>> {
  const request = await ctx.env.DB.prepare('SELECT project_id FROM requests WHERE id = ?').bind(row.id).first<{ project_id: string }>();
  if (!request) return {};
  const { results } = await ctx.env.DB.prepare("SELECT DISTINCT name FROM capability_needs WHERE request_id = ? AND kind = 'secret'")
    .bind(row.id).all<{ name: string }>();
  const names = new Set((results ?? []).map((r) => r.name));
  for (const name of keyNamesIn(`${row.waiting_note ?? ''} ${optionsOf(row).join(' ')}`)) names.add(name);
  if (names.size === 0) return {};
  return supplyFromKits(ctx.env, String(request.project_id), [...names], fetcher);
}

const ACCESS_DECISION = 'Trong thẩm quyền của AI (RT-0937): AI hub cấp quyền thay owner. Thiếu khoá → request_capability; thiếu quyền/truy cập → '
  + 'request_imac_access (tự duyệt, iMac cấp ngay); step-up tự cho phép. Không hỏi owner lại về quyền.';

/** True when this same question was already auto-answered LOOP_REPEATS times in the window (the answer did not settle it). */
export async function isLoop(ctx: Ctx, requestId: number, print: string, now = Date.now()): Promise<boolean> {
  const { results } = await ctx.env.DB.prepare("SELECT detail FROM events WHERE request_id = ? AND kind = 'owner_wait_auto_answered' AND created_at >= ?")
    .bind(requestId, new Date(now - LOOP_WINDOW_MS).toISOString()).all<{ detail: string }>();
  const same = (results ?? []).filter((r) => String(r.detail).startsWith(`${print}|`)).length;
  return same >= LOOP_REPEATS;
}

export async function releaseOwnerWaits(ctx: Ctx, now = Date.now(), fetcher: Fetcher = fetch): Promise<number> {
  if (!(await loadTuning(ctx.env)).owner_wait_auto_answer) return 0;
  // A step-up tap and an open decision card were already put to the owner on purpose (tierOf said owner): left alone.
  const { results } = await ctx.env.DB.prepare(
    `SELECT r.id, r.waiting_note, r.waiting_options, r.owner_hold FROM requests r
      WHERE r.status = 'in_progress' AND r.waiting_on = 'owner'
        AND NOT EXISTS (SELECT 1 FROM cloud_stepups s WHERE s.request_id = r.id AND s.status = 'pending')
        AND NOT EXISTS (SELECT 1 FROM decision_asks d WHERE d.request_id = r.id AND d.status = 'open')
      ORDER BY r.id LIMIT 50`,
  ).all<OwnerWait>();
  let released = 0;
  for (const row of results ?? []) {
    const access = pickAccessAnswer(row);
    const { release, choice } = access.release ? access : pickOwnerAnswer(row);
    if (!release) continue;
    const print = waitFingerprint(row.waiting_note ?? '');
    if (await isLoop(ctx, row.id, print, now)) continue;
    const picked = choice ? ` Chọn "${choice}".` : '';
    let supplied = '';
    if (access.release && !access.imac) {
      try {
        const done = Object.keys(await resupplyKeys(ctx, row, fetcher));
        if (done.length) supplied = ` Hub đã cấp lại vào kit: ${done.join(', ')} (token Fly mint mới); lấy lại kit rồi làm tiếp.`;
      } catch (error) {
        console.warn(JSON.stringify({ event: 'owner_wait_resupply_failed', request_id: row.id, error: String(error) }));
      }
    }
    const decision = access.release
      ? access.imac
        ? `${ACCESS_DECISION}${picked} Bước chỉ iMac làm được đã chuyển cho iMac (Bắt buộc iMac xử lý).`
        : `${ACCESS_DECISION}${picked}${supplied}`
      : choice
        ? `Trong thẩm quyền của AI (RT-0937): AI hub đã chọn thay owner "${choice}". Làm tiếp theo lựa chọn này, ghi quyết định vào bình luận.`
        : 'Trong thẩm quyền của AI (RT-0937): tự quyết theo thực hành tốt nhất và quy tắc hiện hành. Làm tiếp, ghi quyết định vào bình luận; không chờ owner.';
    try {
      if (access.imac) await ctx.env.DB.prepare('UPDATE requests SET requires_imac = 1, imac_pref = 4 WHERE id = ?').bind(row.id).run();
      await setWaiting(ctx, row.id, { waiting_on: 'scheduled', resume_at: new Date(now + 60_000).toISOString(), note: decision });
      await ctx.env.DB.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'AI hub (trong thẩm quyền)', 'agent', 'owner_wait_auto_answered', ?, ?)")
        .bind(row.id, `${print}|${choice || 'tự quyết'}`.slice(0, 300), new Date(now).toISOString()).run();
      released += 1;
    } catch (error) {
      console.warn(JSON.stringify({ event: 'owner_wait_release_failed', request_id: row.id, error: String(error) }));
    }
  }
  return released;
}
