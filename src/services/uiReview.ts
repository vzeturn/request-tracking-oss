import { uiReviewProjects } from '../deployment';
import type { Env } from '../env';
import { fileProposal } from './aiLoop';
import { autonomyPause } from './autonomyPause';
import { getSetting, setSetting } from './settings';

/**
 * Weekly modern-UI review (RT-1173, ADR 0141), the recurring form of the guest-app review of RT-1134. Once per ISO week
 * (Vietnam time, from Monday) one approved review request is filed per project that has a user interface. The cloud
 * session that takes it screens every main view, scores it on layout, spacing and consistency, files one fix request per
 * finding with a before image and, once fixed, an after image. The cron itself calls no model and writes no code.
 *
 * Bounds: one request per project per week (the week is part of the title and of the setting `ui_review_week`, which
 * moves only when every project was filed or already had its request); a project with an earlier review still open is
 * skipped, so a slow project never piles up reviews. Pause: setting `ui_review_paused` = '1' or the autonomy pause.
 */

export const WEEK_KEY = 'ui_review_week';
export const PAUSED_KEY = 'ui_review_paused';
export const PROJECTS_KEY = 'ui_review_projects';
export const TITLE_PREFIX = 'Rà giao diện hiện đại hằng tuần';

export const CRITERIA: ReadonlyArray<{ id: string; label: string; ask: string }> = [
  { id: 'layout', label: 'Bố cục', ask: 'Nhóm nội dung rõ, thứ tự đọc đúng, điểm nhấn và nút chính nằm đúng chỗ, không lệch hàng, không tràn hay cắt chữ.' },
  { id: 'spacing', label: 'Khoảng trống', ask: 'Không có khoảng trống vô nghĩa, lề và khoảng cách theo một nhịp (bội của 4/8), thẻ và danh sách không rỗng hoặc dính nhau.' },
  { id: 'consistency', label: 'Nhất quán', ask: 'Cùng một kiểu tiêu đề, nút, thẻ, màu và biểu tượng ở mọi màn; dùng token và thành phần dùng chung, không viết riêng.' },
];

export type UiReviewRun = { skipped: 'paused' | 'not_monday' | 'done' } | { week: string; filed: Array<{ project: string; id: number }>; existing: string[]; failed: string[] };

/** ISO week of the Vietnam calendar day at `now`, "2026-W48"; `monday` is true on that day's Monday. Pure. */
export function vietnamWeek(now: number): { week: string; monday: boolean } {
  const local = new Date(now + 7 * 3_600_000);
  const day = (local.getUTCDay() + 6) % 7; // Monday = 0
  const thursday = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - day + 3));
  const yearStart = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  const number = Math.floor((thursday.getTime() - yearStart) / (7 * 86_400_000)) + 1;
  return { week: `${thursday.getUTCFullYear()}-W${String(number).padStart(2, '0')}`, monday: day === 0 };
}

export function reviewDescription(project: string, week: string): string {
  return [
    `Rà soát giao diện hằng tuần (${week}) của dự án ${project}, cùng cách làm với RT-1134: chấm từng màn hình chính theo ba tiêu chí, sửa lỗi nặng nhất, chụp ảnh trước và sau.`,
    '**Tiêu chí:**',
    ...CRITERIA.map((c) => `- ${c.label}: ${c.ask}`),
    '**Cách làm:**',
    '1. Dựng bản đang chạy (hoặc chụp bằng bộ ảnh test sẵn có của dự án) và liệt kê các màn hình chính, kể cả trạng thái rỗng, đang tải và lỗi.',
    '2. Chụp mỗi màn ở khổ điện thoại và khổ máy tính (ảnh TRƯỚC), chấm từng tiêu chí 0-5 và gán mức Critical/High/Medium/Low.',
    '3. Mỗi lỗi Critical/High mở một yêu cầu sửa riêng (create_request, type ui) kèm ảnh TRƯỚC (upload_link); lỗi Medium/Low gom vào báo cáo. Lỗi nhỏ trong một màn có thể sửa ngay trong phiên này.',
    '4. Sau khi sửa, chụp lại đúng màn đó (ảnh SAU) và đính kèm vào yêu cầu sửa.',
    '5. Bàn giao với báo cáo Artifact (điểm từng màn theo tiêu chí) và danh sách yêu cầu sửa kèm ảnh trước/sau.',
  ].join('\n');
}

/**
 * Projects with a UI (RT-1173): setting `ui_review_projects` (comma list), else the var UI_REVIEW_PROJECTS; none: the
 * review files nothing.
 */
async function targets(env: Env): Promise<string[]> {
  const ids = (await getSetting(env, PROJECTS_KEY)).split(',').map((s) => s.trim()).filter(Boolean);
  return ids.length > 0 ? ids : uiReviewProjects(env);
}

/** Cron entry. Idempotent per week: a retry files only the projects that still have no request of the week. */
export async function runUiReview(env: Env, now: number): Promise<UiReviewRun> {
  if ((await getSetting(env, PAUSED_KEY)) === '1' || (await autonomyPause(env)).paused) return { skipped: 'paused' };
  const { week, monday } = vietnamWeek(now);
  if (await getSetting(env, WEEK_KEY) === week) return { skipped: 'done' };
  if (!monday) {
    // First run ever or after an outage: wait for the next Monday, never file mid-week.
    return { skipped: 'not_monday' };
  }
  const filed: Array<{ project: string; id: number }> = [];
  const existing: string[] = [];
  const failed: string[] = [];
  for (const project of await targets(env)) {
    const result = await fileProposal(env, {
      project_id: project,
      title: `${TITLE_PREFIX} ${week}`,
      description: reviewDescription(project, week),
      business_reason: 'Giao diện cũ dần theo từng bản phát hành; rà đều mỗi tuần để lỗi bố cục, khoảng trống và lệch kiểu bị sửa sớm, có ảnh trước/sau làm bằng chứng.',
      acceptance_criteria: [
        '1. Báo cáo chấm các màn hình chính theo bố cục, khoảng trống, nhất quán (mỗi điểm có ảnh).',
        '2. Mỗi lỗi Critical/High có một yêu cầu sửa riêng kèm ảnh trước và sau (hoặc ảnh trước và lý do chưa sửa).',
        '3. Danh sách yêu cầu sửa với liên kết ảnh trong phần bàn giao.',
      ].join('\n'),
      owner_provides: '',
      priority: 'low',
      approveNow: true,
      roadmap: true, // origin ai_roadmap is the path that files an approved request (see qualityReview.ts)
      footer: '_Rà giao diện hằng tuần của hub (RT-1173): đã duyệt, chi phí AI thấp; tạm dừng bằng setting ui_review_paused = 1._',
    });
    if (result.id !== null) filed.push({ project, id: result.id });
    else if (result.reason === 'duplicate' || result.reason === 'unknown_project') existing.push(project);
    else failed.push(`${project}: ${result.reason}`);
  }
  // A failed filing keeps the week open so the next run retries only what is missing.
  if (failed.length === 0) await setSetting(env, WEEK_KEY, week, new Date(now).toISOString());
  console.info(JSON.stringify({ event: 'ui_review_run', week, filed, existing, failed }));
  if (failed.length > 0) throw new Error(`ui review not filed: ${failed.join('; ')}`);
  return { week, filed, existing, failed };
}
