import { forbidden, invalid, type Env } from '../env';
import { INDUSTRY_BENCHMARKS, benchmarksFor, type BenchmarkRef } from '../platform/industryBenchmarks';
import { TERMINAL_STATUSES, requestCode } from '../shared';
import { fileProposal } from './aiLoop';
import type { Ctx } from './context';
import { crawlRun, type CrawlPage } from './demoCrawlStore';
import { growthPause, readGrowthConfig, type DemoGrowthConfig } from './demoGrowthConfig';
import { DIMENSIONS, MISSING_NOTE, UI_FIRST, type DemoScorecard, type Dimension } from './demoScore';
import { featureOf } from './industryChecklist';
import { vietnamWeek } from './uiReview';

/**
 * Auto-filed upgrade requests from the weekly demo score (RT-1407 slice 5, ADR 0152). After a demo is scored, a project
 * under demo_growth.file_below gets one approved request for its weakest dimension, UI/UX first (function only when no
 * UI/UX dimension is weak). Each request carries the masked crawl pictures of the pages the notes name (desktop and
 * mobile, test accounts only), the notes, and 1-3 industry leaders with their source. No model call runs here.
 *
 * Bounds (ADR 0140): rts_per_project_week (at most 1) per project and week, max_open (at most 8) open across projects,
 * never while the project has one open (title prefix) or an open request with a similar title (fileProposal), weakest
 * projects first. Pause: demo_growth.filing_paused, demo_growth.paused or the autonomy pause.
 */

export const TITLE_PREFIX = 'Nâng cấp demo';
/** Pictures attached per request: enough for desktop + mobile of the worst two pages. */
export const MAX_SHOTS = 4;
const FILER = 'hub:demo-growth';

export const DIMENSION_LABEL: Record<Dimension, string> = {
  design_system: 'Hệ thống thiết kế', ux_flows: 'Luồng UX', function: 'Chức năng so với chuẩn ngành', a11y: 'Trợ năng', perf: 'Hiệu năng',
};
const FIX: Record<Dimension, string> = {
  ux_flows: 'Sửa trang không tải, bỏ tràn ngang, vùng chạm >= 24 px, chữ >= 12 px, mỗi trang một h1 và landmark main; rút ngắn luồng chính như các sản phẩm dẫn đầu dưới đây.',
  design_system: 'Đưa màu, khoảng cách, cỡ chữ và bo góc về token dùng chung (CSS variables), khoảng cách theo lưới 4 px, tối đa 2 họ font, 7 cỡ chữ, 4 bo góc.',
  a11y: 'Sửa lỗi axe critical và serious trước (tương phản, nhãn, vai trò ARIA, thứ tự focus) theo WCAG 2.2 AA.',
  perf: 'Đưa LCP p75 về <= 2.5 s và CLS p75 <= 0.1 (ảnh có kích thước, tải trễ ngoài màn hình, chia nhỏ bundle, cache).',
  function: 'Bổ sung chức năng còn thiếu so với chuẩn ngành, ưu tiên chức năng mà các sản phẩm dẫn đầu dưới đây đều có.',
};

export type Skip = 'score_ok' | 'no_weak_dimension' | 'week_cap' | 'open_upgrade' | 'max_open' | 'no_reference' | 'no_screenshot' | 'duplicate' | 'unknown_project' | 'unmeasured';
export interface FilingRun {
  week: string;
  paused?: string;
  filed: Array<{ project: string; request: string; dimension: Dimension; shots: number }>;
  skipped: Array<{ project: string; reason: Skip; detail?: string }>;
}

/** The dimension to file: the weakest of those under weak_share, UI/UX before function. Pure. */
export function pickDimension(card: Pick<DemoScorecard, 'dimensions'>, weakShare: number): Dimension | null {
  const weak = (Object.keys(DIMENSIONS) as Dimension[]).filter((d) => card.dimensions[d]?.measured && card.dimensions[d].ratio < weakShare);
  const order = (d: Dimension) => (d === 'function' ? 1 : 0);
  return weak.sort((a, b) => order(a) - order(b) || card.dimensions[a].ratio - card.dimensions[b].ratio || UI_FIRST.indexOf(a) - UI_FIRST.indexOf(b))[0] ?? null;
}

/** Pictures to attach: pages the notes name first, then one per viewport of the rest, at most `max`. Pure. */
export function pickShots(pages: CrawlPage[], notes: string[], max = MAX_SHOTS): CrawlPage[] {
  const pictured = pages.filter((p) => p.r2_key !== null && (p.route !== 'login' || p.status !== 'ok'));
  const named = (p: CrawlPage) => notes.some((n) => n.includes(`${p.route} (${p.viewport})`));
  const picked = pictured.filter(named);
  for (const viewport of ['desktop', 'mobile']) {
    if (!picked.some((p) => p.viewport === viewport)) {
      const extra = pictured.find((p) => p.viewport === viewport && !picked.includes(p));
      if (extra) picked.push(extra);
    }
  }
  return picked.slice(0, max);
}

/** Industry leaders to cite: those covering the missing features for function, the domain leaders otherwise. */
export function referencesFor(card: Pick<DemoScorecard, 'domain' | 'features'>, dimension: Dimension): BenchmarkRef[] {
  const refs = dimension === 'function' ? benchmarksFor(card.domain, card.features.missing, 3) : [];
  return refs.length > 0 ? refs : benchmarksFor(card.domain, [], 3);
}

function describe(project: string, week: string, card: DemoScorecard, dimension: Dimension, refs: BenchmarkRef[], shots: string[]): string {
  const dims = (Object.keys(DIMENSIONS) as Dimension[]).map((d) => {
    const s = card.dimensions[d];
    return `- ${DIMENSION_LABEL[d]} (${d}): ${s.measured ? `${s.points}/${s.max}` : 'chưa đo'}${d === dimension ? ' <- yếu nhất' : ''}`;
  });
  const notes = card.dimensions[dimension].notes.filter((n) => !n.startsWith(MISSING_NOTE)); // named below, in Vietnamese
  const missing = card.features.missing.map((id) => featureOf(card.domain, id)?.label ?? id);
  const principle = (id: string) => INDUSTRY_BENCHMARKS.find((b) => b.id === id)?.principles ?? '';
  return [
    `Điểm demo tuần ${week} của ${project}: ${card.score}/100 (rubric ${card.rubric}, lượt crawl ${card.run_id.slice(0, 12)}, tài khoản TEST, dữ liệu đã che).`,
    ...dims,
    `**Mục yếu nhất: ${DIMENSION_LABEL[dimension]}.** Ghi nhận của lượt crawl:`,
    ...(notes.length ? notes.map((n) => `- ${n}`) : ['- (không có ghi chú chi tiết)']),
    ...(dimension === 'function' && missing.length ? [`Chức năng còn thiếu so với chuẩn ngành: ${missing.join(', ')}.`] : []),
    `**Việc cần làm:** ${FIX[dimension]}`,
    '**Tham chiếu chuẩn ngành (sản phẩm dẫn đầu):**',
    ...refs.map((r) => `- ${r.title} (${r.source})${r.covers.length ? `: có ${r.covers.map((id) => featureOf(card.domain, id)?.label ?? id).join(', ')}` : ''}. ${principle(r.id)}`),
    `**Ảnh TRƯỚC (đính kèm):** ${shots.join(', ')}.`,
  ].join('\n');
}

async function attachShot(env: Env, requestId: number, page: CrawlPage, week: string, at: string): Promise<string | null> {
  const object = await env.FILES.get(page.r2_key!);
  if (!object) {
    console.warn(JSON.stringify({ event: 'demo_upgrade_shot_missing', request: requestId, key: page.r2_key }));
    return null;
  }
  const bytes = await object.arrayBuffer();
  const id = crypto.randomUUID();
  const key = `requests/${requestId}/${id}.png`;
  const filename = `${page.project}-${week}-${page.route}-${page.viewport}.png`;
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: 'image/png' } });
  const db = env.DB;
  try {
    await db.batch([
      db.prepare(
        `INSERT INTO attachments (id, request_id, comment_id, draft, filename, content_type, size, r2_key, uploaded_by, created_at)
         VALUES (?, ?, NULL, 0, ?, 'image/png', ?, ?, ?, ?)`,
      ).bind(id, requestId, filename, bytes.byteLength, key, FILER, at),
      db.prepare("INSERT INTO events (request_id, actor, actor_kind, kind, detail, created_at) VALUES (?, 'Trợ lý AI', 'agent', 'file_added', ?, ?)")
        .bind(requestId, filename, at),
    ]);
  } catch (error) {
    // The row is the source of truth: an object without a row would be an orphan nobody can see or delete.
    await env.FILES.delete(key);
    throw error;
  }
  return filename;
}

interface Card { project_id: string; score: number; parts: string; filed: string }
const openStatuses = TERMINAL_STATUSES.map(() => '?').join(', ');

async function openUpgrade(env: Env, project: string | null): Promise<{ n: number; id: number | null }> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n, MIN(id) AS id FROM requests WHERE title LIKE ? AND status NOT IN (${openStatuses})${project ? ' AND project_id = ?' : ''}`,
  ).bind(`${TITLE_PREFIX}%`, ...TERMINAL_STATUSES, ...(project ? [project] : [])).first<{ n: number; id: number | null }>();
  return { n: row?.n ?? 0, id: row?.id ?? null };
}

async function fileOne(env: Env, week: string, row: Card, card: DemoScorecard, config: DemoGrowthConfig, at: string): Promise<FilingRun['filed'][number] | { skip: Skip; detail?: string }> {
  const dimension = pickDimension(card, config.weak_share);
  if (!dimension) return { skip: 'no_weak_dimension' };
  const open = await openUpgrade(env, row.project_id);
  if (open.n > 0) return { skip: 'open_upgrade', detail: requestCode(open.id!) };
  const refs = referencesFor(card, dimension);
  if (refs.length === 0) return { skip: 'no_reference', detail: card.domain };
  const pages = card.run_id ? await crawlRun({ env }, row.project_id, card.run_id) : []; // the scored run, even if a later one stopped half-way
  const shots = pickShots(pages, card.dimensions[dimension].notes);
  if (shots.length === 0) return { skip: 'no_screenshot' };
  const names = shots.map((p) => `${p.project}-${week}-${p.route}-${p.viewport}.png`);
  const target = Math.ceil(DIMENSIONS[dimension] * config.weak_share);
  const filed = await fileProposal(env, {
    project_id: row.project_id,
    title: `${TITLE_PREFIX} ${row.project_id}: ${DIMENSION_LABEL[dimension]} (${week})`,
    description: describe(row.project_id, week, card, dimension, refs, names),
    business_reason: 'Demo là thứ khách và đối tác thấy đầu tiên; điểm thấp ở một mục kéo cả sản phẩm xuống dưới chuẩn của các sản phẩm dẫn đầu cùng ngành.',
    acceptance_criteria: [
      `1. Lượt crawl demo kế tiếp (tài khoản TEST) chấm mục ${DIMENSION_LABEL[dimension]} >= ${target}/${DIMENSIONS[dimension]} trên get_demo_scorecards, không mục nào khác giảm.`,
      '2. Ảnh SAU cùng màn, cùng khổ (desktop/mobile) với từng ảnh TRƯỚC đính kèm, có trong phần bàn giao.',
      '3. Phần bàn giao nêu đã áp dụng điểm nào của sản phẩm dẫn đầu được tham chiếu.',
    ].join('\n'),
    owner_provides: '',
    priority: 'normal',
    approveNow: true,
    roadmap: true,
    footer: '_Yêu cầu nâng cấp tự lập từ điểm demo hằng tuần (RT-1407, ADR 0152): đã duyệt trong giới hạn demo_growth (rts_per_project_week, max_open, file_below, weak_share); tạm dừng bằng set_demo_growth_config {"filing_paused": true}._',
  });
  if (filed.id === null) {
    if (filed.reason === 'duplicate') return { skip: 'duplicate', detail: requestCode(filed.duplicateOf!) };
    if (filed.reason === 'unknown_project') return { skip: 'unknown_project' };
    throw new Error(`demo upgrade not filed for ${row.project_id}: ${filed.reason}`);
  }
  let attached = 0;
  for (const page of shots) if (await attachShot(env, filed.id, page, week, at)) attached += 1;
  const code = requestCode(filed.id);
  const before = JSON.parse(row.filed) as string[];
  await env.DB.prepare("UPDATE project_scorecards SET filed = ? WHERE project_id = ? AND week = ? AND kind = 'demo'")
    .bind(JSON.stringify([...before, code]), row.project_id, week).run();
  return { project: row.project_id, request: code, dimension, shots: attached };
}

/** Cron (after demo_score) and the manual tool: one query when there is nothing to file. */
export async function runDemoFiling(env: Env, now: number, only?: string): Promise<FilingRun> {
  const { week } = vietnamWeek(now);
  const read = await readGrowthConfig(env);
  const pause = await growthPause(env, 'filing', read);
  if (pause.paused) return { week, paused: pause.reason, filed: [], skipped: [] };
  const { config } = read;
  const { results } = await env.DB.prepare(
    "SELECT project_id, score, parts, filed FROM project_scorecards WHERE week = ? AND kind = 'demo' AND score IS NOT NULL" + (only ? ' AND project_id = ?' : '') + ' ORDER BY score, project_id',
  ).bind(...(only ? [week, only] : [week])).all<Card>();
  const run: FilingRun = { week, filed: [], skipped: [] };
  if (results.length === 0) return run;
  let budget = Math.max(0, config.max_open - (await openUpgrade(env, null)).n);
  const at = new Date(now).toISOString();
  for (const row of results) {
    const skip = (reason: Skip, detail?: string) => run.skipped.push({ project: row.project_id, reason, ...(detail ? { detail } : {}) });
    let filedBefore: string[];
    let card: DemoScorecard;
    try {
      filedBefore = JSON.parse(row.filed) as string[];
      card = JSON.parse(row.parts) as DemoScorecard;
    } catch (error) {
      console.error(JSON.stringify({ event: 'demo_upgrade_card_unreadable', project: row.project_id, week, error: String(error) }));
      throw new Error(`demo scorecard of ${row.project_id} ${week} is unreadable`);
    }
    if (filedBefore.length >= config.rts_per_project_week) { skip('week_cap'); continue; }
    if (card.unmeasured || card.score === null) { skip('unmeasured'); continue; }
    if (row.score >= config.file_below) { skip('score_ok'); continue; }
    if (budget <= 0) { skip('max_open'); continue; }
    const outcome = await fileOne(env, week, row, card, config, at);
    if ('skip' in outcome) { skip(outcome.skip, outcome.detail); continue; }
    run.filed.push(outcome);
    budget -= 1;
  }
  if (run.filed.length > 0 || only) console.info(JSON.stringify({ event: 'demo_upgrade_run', week, filed: run.filed, skipped: run.skipped }));
  return run;
}

/** Manual (owner or agent): file now for one project or all, with the same bounds and pauses as the cron. */
export async function fileDemoUpgrades(ctx: Ctx, input: Record<string, unknown>, now = Date.now()): Promise<FilingRun> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
  const project = typeof input.project === 'string' && input.project.trim() !== '' ? input.project.trim() : undefined;
  if (project && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(project)) throw invalid('project must be a project id.');
  return runDemoFiling(ctx.env, now, project);
}
