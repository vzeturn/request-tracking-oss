import { uiReviewProjects } from '../deployment';
import type { Env } from '../env';
import { fileProposal } from './aiLoop';
import { autonomyPause } from './autonomyPause';
import { getSetting, setSetting } from './settings';
import { vietnamWeek } from './uiReview';

/**
 * Customer guide and changelog (RT-1179, ADR 0142). Once per ISO week (Vietnam time, from Monday) one approved request is
 * filed per project: the cloud session that takes it writes the Vietnamese user guide and the customer changelog from the
 * requests the project delivered, and commits them to the project repository. The cron itself calls no model.
 *
 * Bounds: one request per project per week (setting `customer_guide_week` moves only when no filing failed); a project with
 * an earlier guide request still open is skipped (duplicate title check). Pause: `customer_guide_paused` = '1' or the autonomy pause.
 */

export const WEEK_KEY = 'customer_guide_week';
export const PAUSED_KEY = 'customer_guide_paused';
export const PROJECTS_KEY = 'customer_guide_projects';
export const TITLE_PREFIX = 'Cập nhật hướng dẫn sử dụng và nhật ký thay đổi cho khách';

export type CustomerGuideRun = { skipped: 'paused' | 'not_monday' | 'done' } | { week: string; filed: Array<{ project: string; id: number }>; existing: string[]; failed: string[] };

export function guideDescription(project: string, week: string): string {
  return [
    `Cập nhật hằng tuần (${week}) hướng dẫn sử dụng và nhật ký thay đổi dành cho khách của dự án ${project}, viết bằng tiếng Việt, sinh từ các yêu cầu đã giao.`,
    '**Cách làm:**',
    '1. Liệt kê các yêu cầu của dự án đã giao (delivered/accepted) kể từ bản nhật ký trước; bỏ yêu cầu nội bộ (hạ tầng, bảo mật, dọn mã) khỏi bản cho khách.',
    '2. Nhật ký thay đổi: mỗi mục một câu theo ngôn ngữ của khách (tính năng mới, sửa lỗi, thay đổi cách dùng), ghi mã RT và ngày phát hành; không nêu tên khoá, máy chủ hay dữ liệu khách.',
    '3. Hướng dẫn sử dụng: cập nhật từng chức năng bị ảnh hưởng (các bước, màn hình, lưu ý); chức năng mới thêm mục mới, chức năng bị bỏ thì xoá.',
    '4. Lưu vào kho mã của dự án (docs/guide/HUONG_DAN.md và docs/guide/NHAT_KY.md), mở PR và gộp khi xanh.',
  ].join('\n');
}

/** Setting `customer_guide_projects` (comma list), else the UI projects of the var UI_REVIEW_PROJECTS. */
async function targets(env: Env): Promise<string[]> {
  const ids = (await getSetting(env, PROJECTS_KEY)).split(',').map((s) => s.trim()).filter(Boolean);
  return ids.length > 0 ? ids : uiReviewProjects(env);
}

/** Cron entry. Idempotent per week: a retry files only the projects that still have no request of the week. */
export async function runCustomerGuide(env: Env, now: number): Promise<CustomerGuideRun> {
  if ((await getSetting(env, PAUSED_KEY)) === '1' || (await autonomyPause(env)).paused) return { skipped: 'paused' };
  const { week, monday } = vietnamWeek(now);
  if ((await getSetting(env, WEEK_KEY)) === week) return { skipped: 'done' };
  if (!monday) return { skipped: 'not_monday' };
  const filed: Array<{ project: string; id: number }> = [];
  const existing: string[] = [];
  const failed: string[] = [];
  for (const project of await targets(env)) {
    const result = await fileProposal(env, {
      project_id: project,
      title: `${TITLE_PREFIX} ${week}`,
      description: guideDescription(project, week),
      business_reason: 'Khách cần hướng dẫn và nhật ký thay đổi luôn khớp bản đang chạy; sinh từ yêu cầu đã giao thì không phải viết tay sau mỗi lần phát hành.',
      acceptance_criteria: [
        '1. docs/guide/NHAT_KY.md có mục mới cho mọi yêu cầu đã giao trong tuần (tiếng Việt, kèm mã RT và ngày).',
        '2. docs/guide/HUONG_DAN.md cập nhật các chức năng bị ảnh hưởng, không còn mô tả chức năng đã bỏ.',
        '3. Hai tệp đã gộp vào nhánh chính; PR và commit nêu trong phần bàn giao.',
      ].join('\n'),
      owner_provides: '',
      priority: 'low',
      approveNow: true,
      roadmap: true,
      footer: '_Hướng dẫn và nhật ký tự cập nhật của hub (RT-1179): đã duyệt, chi phí AI thấp; tạm dừng bằng setting customer_guide_paused = 1._',
    });
    if (result.id !== null) filed.push({ project, id: result.id });
    else if (result.reason === 'duplicate' || result.reason === 'unknown_project') existing.push(project);
    else failed.push(`${project}: ${result.reason}`);
  }
  if (failed.length === 0) await setSetting(env, WEEK_KEY, week, new Date(now).toISOString());
  console.info(JSON.stringify({ event: 'customer_guide_run', week, filed, existing, failed }));
  if (failed.length > 0) throw new Error(`customer guide not filed: ${failed.join('; ')}`);
  return { week, filed, existing, failed };
}
