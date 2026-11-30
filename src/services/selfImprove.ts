import type { Env } from '../env';
import type { OpsClient } from '../ai/opsAgent';
import { improveModel, runImproveModel } from '../ai/selfImprove';
import { dailyBudget, recordUsage } from './aiusage';
import { fileProposal, loopCap, loopSpent, ROADMAP_FOOTER, ROADMAP_OWNER_FOOTER, type Filed } from './aiLoop';
import { gatherSignals } from './improveSignals';
import { assessmentOf, platformReviewText, saveReview } from './platformReview';
import { computeScorecard, loadScorecard, saveScorecard, scorecardText } from './improveScore';
import { getSetting, setSetting } from './settings';
import { addItem, addStage, loadRoadmap, MAX_AUTO_ROADMAP, MIN_OPEN_LAST_STAGE, ROADMAP_PROJECT, roadmapText } from './roadmap';
import type { ProposalOut } from '../ai/selfImprove';

/**
 * Weekly self-improvement loop (ADR 0029): every Monday from 01:00 UTC, once per week, the hub's AI reads last week's
 * signals, scores the platform itself against its rubric (RT-0182, ADR 0031) and files at most four upgrade proposals as requests that wait for the owner (status submitted,
 * origin 'ai_self', never auto-approved; an access request is 'ai_grant', ADR 0036). A key, environment or access it needs is asked of the project that manages
 * it; that project's session hands it over after the owner approves.
 */

export const WEEK_SETTING = 'self_improve_week';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The Monday (UTC date) of the latest Monday 01:00 UTC at or before `now`: one key per week. */
export function weekKey(now: number): string {
  const shifted = now - HOUR_MS; // Monday 01:00 becomes Monday 00:00
  const day = new Date(shifted).getUTCDay(); // 0 Sunday … 6 Saturday
  const monday = shifted - ((day + 6) % 7) * DAY_MS;
  return new Date(monday).toISOString().slice(0, 10);
}

/** The weekly prompt; the product-name rule names the partner only when PARTNER_NAME is set. */
const system = (env: Env): string => `Bạn là kỹ sư cải tiến của một hệ thống tiếp nhận và xử lý yêu cầu phần mềm có trợ lý AI (xem trước, vận hành qua bảng quản trị, kiểm tra nghiệm thu).
Hai mục tiêu: (1) nhiều việc được AI làm trọn hơn với chi phí thấp hơn (tăng tỷ lệ AI tự làm, giảm chi phí mỗi bước AI tự làm trong bảng điểm); (2) nền tảng ngày càng tốt hơn về giao diện và chức năng, vươn tới dẫn đầu, theo thang đánh giá nền tảng.
Đọc bảng điểm và tín hiệu tuần qua, đề xuất tối đa 3 nâng cấp vận hành, xếp theo (lượng việc mở khoá ÷ chi phí làm và chạy) từ cao xuống. Quy tắc:
- Ưu tiên đòn bẩy rẻ: dùng mô hình rẻ hơn cho một bước, tận dụng bộ nhớ đệm câu lệnh, bớt lượt gọi, cấp công cụ đọc của bảng quản trị thay cho một phiên sửa mã.
- Mỗi đề xuất nêu ước lượng: bao nhiêu việc/tuần được mở khoá và chi phí tăng/giảm bao nhiêu; chi phí đã chạm trần thì ưu tiên giảm chi phí.
- Mỗi đề xuất dựa trên tín hiệu cụ thể (dẫn mã yêu cầu nếu có). Không có tín hiệu đáng làm thì trả danh sách rỗng.
- Thiếu công cụ, khoá, môi trường hay quyền truy cập: đề xuất đặt vào ĐÚNG dự án quản lý thứ đó, nói chính xác cần cung cấp gì và để làm gì.
- Nâng cấp năng lực của chính trợ lý (cách kiểm tra, quy tắc, bước tự động mới): đặt vào dự án request-tracking.
- Luật/tiêu chuẩn cần rà soát: gộp thành MỘT đề xuất cho dự án request-tracking "Rà soát cập nhật danh mục luật và tiêu chuẩn", liệt kê mã cần đối chiếu nguồn chính thức (văn bản mới thay thế, ngày hiệu lực); tuân thủ quan trọng hơn chi phí nên luôn đề xuất khi có mục quá hạn.
- Tự đánh giá nền tảng: chấm MỌI tiêu chí của thang đánh giá 0–5 dựa trên bằng chứng (ảnh chụp mã nguồn, số liệu luồng yêu cầu), so với kiến thức thiết kế và sản phẩm tốt nhất hiện nay; không thấy bằng chứng thì chấm thấp và ghi "chưa thấy". So với tuần trước, nêu tiêu chí tăng/giảm.
- Được thêm ĐÚNG MỘT đề xuất "Nâng cấp nền tảng" cho dự án request-tracking (giao diện hoặc chức năng) nhắm vào tiêu chí điểm thấp mà tác động lớn nhất, hoặc một bước đi trước thời đại từ tiêu chí vision_next; nêu điểm hiện tại, điểm mục tiêu, căn cứ [mã kiến thức]. Đề xuất phải tuân thủ bộ luật và tiêu chuẩn; phần không tuân thủ thì bỏ và nêu cách làm tuân thủ.
- Kiến thức thiết kế cần rà soát: gộp vào đề xuất rà soát danh mục luật và tiêu chuẩn (hoặc tạo một đề xuất "Rà soát cập nhật kiến thức thiết kế" nếu chưa có), liệt kê mã và nguồn cần đối chiếu.
- Bài học: tối đa 3 bài học mới áp dụng được cho nền tảng, mỗi bài một câu, có căn cứ; không lặp bài học đã có.
- Không lặp lại đề xuất còn mở. Không đề xuất việc chạm tới tiền, triển khai bản mới hay quyền người dùng trừ khi chỉ để chủ dự án quyết định.
- LỘ TRÌNH SỐNG (RT-0556): đọc phần Lộ trình. Lộ trình không bao giờ cạn và luôn hướng tới "vừa chuẩn vừa dẫn đầu". Mỗi tuần đề xuất tối đa ${MAX_AUTO_ROADMAP} việc lộ trình cho dự án request-tracking (roadmap_stage = seq chặng nhận việc, hoặc -1 cho chặng mới), mỗi việc gắn nhãn "s:<khung chuẩn>" (thang 100, DORA, OWASP LLM/Agentic, NIST AI RMF, ISO/IEC 42001, SLSA, FinOps, Luật AI 134/2025) và/hoặc "f:<trục tương lai>" (mục tiêu, tự học, chứng minh, sự kiện, dự báo, độc lập, liên thông, giá trị), dẫn số đo làm căn cứ và chi phí ước tính. Ưu tiên việc mở khoá chặng hiện tại và điều kiện chuyển chặng. Khi lộ trình báo chặng cuối còn dưới ${MIN_OPEN_LAST_STAGE} việc chưa xong: điền next_stage và đề xuất ít nhất ${MIN_OPEN_LAST_STAGE} việc với roadmap_stage = -1. Việc cần chi tiền mới, pháp lý/hợp đồng, hoặc thao tác không đảo ngược trên dữ liệu khách: needs_owner = true. Không trùng việc đã có trong lộ trình.
- Tiếng Việt đơn giản; không khoá, mật khẩu, đường dẫn nội bộ${(env.PARTNER_NAME ?? '').trim() ? `; tên sản phẩm chỉ dùng ${(env.PARTNER_NAME ?? '').trim()}` : ''}.
Kết thúc bằng đúng một đối tượng JSON theo lược đồ đã cho.`;

export interface SelfImproveRun {
  week: string;
  filed: number[];
  duplicates: number;
  skipped: '' | 'off' | 'no_key' | 'not_due' | 'budget' | 'late';
}

/**
 * A cron round lives at most 15 minutes and the weekly call may take 8, so a round already older than this leaves the
 * week unclaimed for the next round instead of being cut mid-call after the claim (RT-0318 review).
 */
export const IMPROVE_LATE_MS = 6 * 60_000;

/** Cron: at most one model call per week. `roundAge` is how long the cron round has already run (ms). */
export async function runSelfImprove(env: Env, now: number, client: OpsClient | null, roundAge: () => number = () => 0): Promise<SelfImproveRun> {
  const week = weekKey(now);
  const skip = (skipped: SelfImproveRun['skipped'], extra: Record<string, unknown> = {}): SelfImproveRun => {
    if (skipped !== 'not_due') console.info(JSON.stringify({ event: 'self_improve_skipped', reason: skipped, week, ...extra }));
    return { week, filed: [], duplicates: 0, skipped };
  };
  if (env.IMPROVE_OFF === '1') return skip('off');
  if ((await getSetting(env, WEEK_SETTING)) === week) return skip('not_due');
  if (!client) return skip('no_key');
  const spent = await loopSpent(env, now);
  if (spent >= loopCap(env)) return skip('budget', { spent, cap: loopCap(env) });
  const today = await dailyBudget(env, 'improve', now);
  if (!today.ok) return skip('budget', { spent: today.spent, cap: today.limit });
  if (roundAge() > IMPROVE_LATE_MS) return skip('late', { round_age_ms: roundAge() });
  // Claimed before the call: a failing call is not retried every run of the week (one call per week, at most).
  if (!(await setSetting(env, WEEK_SETTING, week, new Date(now).toISOString()))) return skip('not_due');
  const card = await computeScorecard(env, now, week);
  const previous = await loadScorecard(env, weekKey(now - 7 * DAY_MS));
  await saveScorecard(env, card, now);
  const score = scorecardText(card, previous);
  const [signals, platform, roadmap] = await Promise.all([gatherSignals(env, now), platformReviewText(env, now, weekKey(now - 7 * DAY_MS)), loadRoadmap(env)]);
  const run = await runImproveModel(client, improveModel(env), system(env),
    `# Bảng điểm tuần ${week}\n\n${score}\n\n# Tín hiệu tuần ${week}\n\n${signals}\n\n# TỰ ĐÁNH GIÁ NỀN TẢNG\n\n${platform}\n\n# LỘ TRÌNH\n\n${roadmapText(roadmap)}`);
  await recordUsage(env, 'improve', run.usage, run.job);
  const assessment = assessmentOf(week, run.assessment);
  if (assessment.scores.length || run.lessons.length) await saveReview(env, assessment, run.lessons.map((l) => ({ ...l, week })), now);
  const results: Filed[] = [];
  const stageSeqs = new Set(roadmap.stages.map((st) => st.seq));
  let newStage: number | null = null;
  let autoApproved = 0;
  for (const proposal of run.proposals) {
    const target = await roadmapTarget(env, proposal, stageSeqs, run.next_stage, () => newStage, (seq) => { newStage = seq; stageSeqs.add(seq); }, now);
    const go = target !== null && !proposal.needs_owner && !proposal.owner_provides.trim() && autoApproved < MAX_AUTO_ROADMAP;
    if (go) autoApproved += 1;
    const filed = await fileProposal(env, {
      ...proposal, context: `**Bảng điểm tuần ${week} khi đề xuất:**\n\n${score}`,
      ...(target !== null ? { roadmap: true, approveNow: go, footer: go ? ROADMAP_FOOTER : ROADMAP_OWNER_FOOTER } : {}),
    });
    if (target !== null && filed.id !== null) {
      await addItem(env, target, { text: proposal.title, tags: proposal.tags, requestIds: [filed.id], evidence: proposal.business_reason }, now);
    }
    results.push(filed);
  }
  const filed = results.flatMap((r) => (r.id !== null ? [r.id] : []));
  const duplicates = results.filter((r) => r.reason === 'duplicate').length;
  console.info(JSON.stringify({
    event: 'self_improve_done', week, stop: run.stop, proposed: run.proposals.length, filed, duplicates,
    platform_avg: assessment.average, roadmap_auto: autoApproved, roadmap_new_stage: newStage, lessons: run.lessons.length,
    ai_share: card.ai_share, usd_per_ai_step: card.usd_per_ai_step, rejected: results.filter((r) => r.reason === 'unknown_project' || r.reason === 'invalid').length, cost_usd: run.usage.costUsd,
  }));
  return { week, filed, duplicates, skipped: '' };
}

/**
 * The stage seq a proposal goes to on the roadmap, or null when it is not a roadmap item. -1 opens the next stage once
 * (from next_stage); an unknown seq falls back to the last stage. Only the hub's own project carries roadmap items.
 */
async function roadmapTarget(
  env: Env, proposal: ProposalOut, seqs: Set<number>, next: { name: string; horizon: string; theme: string; gate: string } | null,
  opened: () => number | null, open: (seq: number) => void, now: number,
): Promise<number | null> {
  const asked = proposal.roadmap_stage ?? 0;
  if (asked === 0 || proposal.project_id !== ROADMAP_PROJECT) return null;
  if (asked === -1) {
    const existing = opened();
    if (existing !== null) return existing;
    if (!next) return seqs.size ? Math.max(...seqs) : null;
    const seq = await addStage(env, next, now);
    open(seq);
    return seq;
  }
  if (seqs.has(asked)) return asked;
  return seqs.size ? Math.max(...seqs) : null;
}
