import { publicUrl, siteNote, type DeploymentVars } from '../deployment';
import type { Env } from '../env';
import { requestCode } from '../shared';
import { fileProposal } from './aiLoop';
import { autonomyPause } from './autonomyPause';
import { getSetting, setSetting } from './settings';
import { vietnamWeek } from './uiReview';

/**
 * Weekly backup + restore drill (RT-1169, docs/RECOVERY.md "Weekly drill"). Once per ISO week (Vietnam time), in the D1
 * export window 02:00-05:00 GMT+7 (RT-1210), the hub files one approved request on request-tracking. The cloud session
 * that takes it starts the scratch Docker host and runs scripts/backup-drill.mjs --open-rt over every target (the hub D1
 * and each database scripts/backup-drill.targets.json lists): a fresh backup is restored into a throwaway
 * environment, tables, row counts and schema are compared, RTO/RPO measured, the environment deleted, and a failed target
 * opens an urgent request. The cron also watches the drill itself: a drill not delivered DEADLINE_MS after it was filed
 * files one urgent request, so a drill that never ran is not mistaken for one that passed. Calls no model, writes no code.
 *
 * Bounds: one drill per week (the week is in the title and in the setting `backup_drill_week`); a missed Monday window is
 * caught up in the next day's window of the same week; while last week's drill is still open the new one counts as its
 * duplicate and is not filed (the overdue alert covers it); one overdue alert per drill (setting `backup_drill_overdue`).
 * Pause: setting `backup_drill_paused` = '1' or the autonomy pause.
 */

export const WEEK_KEY = 'backup_drill_week';
export const OVERDUE_KEY = 'backup_drill_overdue';
export const PAUSED_KEY = 'backup_drill_paused';
export const DRILL_PROJECT = 'request-tracking';
export const TITLE_PREFIX = 'Diễn tập sao lưu và phục hồi hằng tuần';
/** Few words in common with the drill title: fileProposal treats titles with word overlap >= 0.6 as duplicates. */
export const OVERDUE_PREFIX = 'Quá hạn kiểm khôi phục dữ liệu';
/** Leaves room for a drill filed outside the window to wait for the next 02:00 D1 slot and still finish. */
export const DEADLINE_MS = 48 * 3_600_000;
/** 02:00-05:00 GMT+7 (19:00-22:00 UTC): a D1 export blocks the live hub database, so the drill starts only then. */
export const WINDOW_VN: readonly [number, number] = [2, 5];
const DONE = new Set(['delivered', 'accepted']);

export interface BackupDrillRun { filed: number | null; overdue: number | null; skipped?: 'paused' }

/** Hour of the Vietnam clock (GMT+7, no daylight saving) at `now`. Pure. */
export function vietnamHour(now: number): number {
  return new Date(now + 7 * 3_600_000).getUTCHours();
}

/** Keys the drill loads when the deployment names none (var BACKUP_DRILL_KEYS; "{hub}" = PUBLIC_URL). */
const DEFAULT_DRILL_KEYS =
  'kit request-tracking `FLY_ORG_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `RT_MCP_URL`, `RT_MCP_TOKEN` ' +
  'và mọi khoá chỉ đọc mà scripts/backup-drill.targets.json nêu cho từng mục tiêu';

export function drillDescription(week: string, env: DeploymentVars): string {
  const hub = publicUrl(env);
  const keys = siteNote(env.BACKUP_DRILL_KEYS, DEFAULT_DRILL_KEYS, hub);
  const notes = siteNote(env.BACKUP_DRILL_NOTES, '', hub);
  return [
    `Diễn tập sao lưu và khôi phục hằng tuần (${week}), RT-1169, cách làm ở docs/RECOVERY.md mục "Weekly drill". Không sửa mã, không commit, không deploy.`,
    '**Cách làm:**',
    `1. Bật máy Docker tạm: \`curl -fsSL ${hub}/cloud/docker-host.sh | bash -s up\`, rồi \`export DOCKER_HOST=tcp://127.0.0.1:2375\` (khoá DOCKER_TUNNEL_* trong kit request-tracking).`,
    `2. Nạp khoá vào biến môi trường, không in ra, không đặt trên dòng lệnh: ${keys}.`,
    '3. Trong khung 02:00-05:00 GMT+7: `node scripts/backup-drill.mjs --report drill.json --open-rt` (mọi mục tiêu). Ngoài khung: chạy từng mục tiêu không phải D1 bằng `--target <tên> --open-rt`, rồi set_waiting scheduled với resume_at 02:00 GMT+7 kế tiếp cho `hub-d1` (bản export D1 chặn DB hub đang chạy, RT-1210).',
    '4. Mục tiêu lỗi: `--open-rt` tự mở yêu cầu khẩn; thiếu RT_MCP_URL/RT_MCP_TOKEN thì create_request priority urgent, nêu mục tiêu và lỗi. Không sửa lỗi trong phiên này.',
    '5. Kiểm không còn môi trường tạm: `docker ps -a --filter name=rt-drill-pg-` rỗng; script tự xoá database D1 `drill-*` và `CT_RT1169_*`.',
    `6. Bàn giao mỗi mục tiêu một dòng: RTO, RPO (bản dump vừa làm và bản chụp ổ đĩa Fly mới nhất), số bảng, số dòng, dọn dẹp.${notes ? ` ${notes}` : ''}`,
  ].join('\n');
}

interface LastDrill { id: number; title: string; status: string; created_at: string }

/** Files one urgent request when the newest drill is still not delivered DEADLINE_MS after it was filed. */
async function watchLast(env: Env, now: number): Promise<number | null> {
  // RT-1547: no LIKE: D1 refuses a LIKE pattern over 50 bytes ("LIKE or GLOB pattern too complex") and the prefix is
  // 53 bytes of UTF-8. substr counts characters, so the bound length is the prefix's code points.
  const prefix = `${TITLE_PREFIX} `;
  const last = await env.DB.prepare('SELECT id, title, status, created_at FROM requests WHERE project_id = ? AND substr(title, 1, ?) = ? ORDER BY id DESC LIMIT 1')
    .bind(DRILL_PROJECT, [...prefix].length, prefix).first<LastDrill>();
  if (!last || DONE.has(last.status) || now - Date.parse(last.created_at) < DEADLINE_MS) return null;
  const week = last.title.slice(TITLE_PREFIX.length).trim();
  if ((await getSetting(env, OVERDUE_KEY)) === week) return null;
  const code = requestCode(last.id);
  const result = await fileProposal(env, {
    project_id: DRILL_PROJECT,
    title: `${OVERDUE_PREFIX} ${week} (${code})`,
    description: [
      `Yêu cầu diễn tập ${code} (tuần ${week}) chưa được bàn giao sau ${DEADLINE_MS / 3_600_000} giờ (trạng thái ${last.status}): bản sao lưu tuần này chưa được chứng minh là khôi phục được.`,
      `Tìm lý do (chưa phiên nào nhận, máy Docker tạm, khoá hết hạn, khôi phục lỗi), chạy lại diễn tập theo ${code} và bàn giao cả hai yêu cầu.`,
    ].join('\n'),
    business_reason: 'Một lượt diễn tập không chạy không được coi là đạt: sao lưu chưa khôi phục thử là sao lưu chưa chắc dùng được.',
    acceptance_criteria: [
      `1. Lý do ${code} không xong được ghi rõ.`,
      '2. Một lượt diễn tập chạy xong, có bảng RTO/RPO theo dự án, hoặc mỗi mục tiêu lỗi có yêu cầu khẩn riêng.',
    ].join('\n'),
    owner_provides: '',
    priority: 'urgent',
    approveNow: true,
    roadmap: true, // origin ai_roadmap is the path that files an approved request (see qualityReview.ts)
    footer: '_Cảnh báo tự động của diễn tập sao lưu hằng tuần (RT-1169); tạm dừng bằng setting backup_drill_paused = 1._',
  });
  if (result.id === null && result.reason !== 'duplicate') throw new Error(`overdue backup drill alert not filed: ${result.reason}`);
  await setSetting(env, OVERDUE_KEY, week, new Date(now).toISOString());
  return result.id;
}

/** Cron entry: watches the last drill, and files this week's drill in the first window tick of the week. Idempotent. */
/**
 * RT-1547: a failed step logs `backup_drill_failed` with the step and its cause and the job still throws (the scheduler
 * records the failure), but a broken overdue watch no longer keeps this week's drill from being filed.
 */
export async function runBackupDrillWeekly(env: Env, now: number): Promise<BackupDrillRun> {
  if ((await getSetting(env, PAUSED_KEY)) === '1' || (await autonomyPause(env)).paused) return { filed: null, overdue: null, skipped: 'paused' };
  const { week } = vietnamWeek(now);
  const failures: Array<{ step: string; error: unknown }> = [];
  const attempt = async <T>(step: string, work: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      console.error(JSON.stringify({ event: 'backup_drill_failed', step, week, error: String(error).slice(0, 500), cause: causeOf(error) }));
      failures.push({ step, error });
      return fallback;
    }
  };
  const overdue = await attempt('watch_last', () => watchLast(env, now), null);
  const filed = await attempt('file_drill', () => fileDrill(env, now, week), null);
  console.info(JSON.stringify({ event: 'backup_drill_weekly', week, filed, overdue, failed: failures.map((f) => f.step) }));
  if (failures.length > 0) {
    throw new Error(`backup drill failed: ${failures.map((f) => `${f.step}: ${String(f.error)}`).join('; ')}`, { cause: failures[0]?.error });
  }
  return { filed, overdue };
}

/** The error's cause chain as text (D1 wraps the SQLite message as the cause), '' when there is none. */
function causeOf(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause === undefined ? '' : String(cause instanceof Error ? cause.message : cause).slice(0, 300);
}

/** Files this week's drill in the first window tick of the week; null outside the window or once filed. */
async function fileDrill(env: Env, now: number, week: string): Promise<number | null> {
  const hour = vietnamHour(now);
  let filed: number | null = null;
  if (hour >= WINDOW_VN[0] && hour < WINDOW_VN[1] && (await getSetting(env, WEEK_KEY)) !== week) {
    const result = await fileProposal(env, {
      project_id: DRILL_PROJECT,
      title: `${TITLE_PREFIX} ${week}`,
      description: drillDescription(week, env),
      business_reason: 'Chỉ bản sao lưu đã khôi phục thử mới chắc dùng được: mỗi tuần khôi phục thật lên môi trường tạm, đo RTO/RPO, phát hiện sớm bản sao lưu hỏng.',
      acceptance_criteria: [
        '1. Mỗi mục tiêu trong scripts/backup-drill.targets.json (trừ pending) đạt, hoặc có một yêu cầu khẩn đã mở cho lỗi của nó.',
        '2. Bàn giao có bảng RTO/RPO theo dự án.',
        '3. Không còn môi trường tạm (container rt-drill-pg-*, database D1 drill-*, database CT_RT1169_*).',
      ].join('\n'),
      owner_provides: '',
      priority: 'high',
      approveNow: true,
      roadmap: true,
      footer: '_Diễn tập sao lưu hằng tuần của hub (RT-1169): đã duyệt; tạm dừng bằng setting backup_drill_paused = 1._',
    });
    if (result.id === null && result.reason !== 'duplicate') throw new Error(`backup drill not filed: ${result.reason}`);
    await setSetting(env, WEEK_KEY, week, new Date(now).toISOString());
    filed = result.id;
  }
  return filed;
}
