import type { AcceptVerdict, Criterion, CriterionStatus, Provider } from '../ai/acceptCheck';

/**
 * Pure text and routing of an AI acceptance verdict (ADR 0029, RT-0176): the table the requester reads, split into
 * what is met and what is still missing, and who the missing items go to.
 */

export const STATUS_TEXT: Record<CriterionStatus, string> = {
  met: 'Đạt',
  not_met: 'Chưa đạt',
  needs_evidence: 'Chưa đủ bằng chứng',
  external: 'Cần kiểm tra tại chỗ',
};
export const PROVIDER_TEXT: Record<Provider, string> = { team: 'Nhóm làm', partner: 'Người gửi', owner: 'Chủ dự án' };
export const VERDICT_TEXT = { pass: 'Đạt', missing_evidence: 'Thiếu bằng chứng', fail: 'Chưa đạt' } as const;

/**
 * Where a verdict goes: `pass` closes as before; `team` goes back to the team (any criterion not met, or evidence the
 * team can give); `owner` waits for the owner; `partner` stays delivered and asks the requester to confirm.
 */
export type Route = 'pass' | 'team' | 'owner' | 'partner';

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);
export const cell = (text: string, max: number): string => clip(text.trim().replace(/\s+/g, ' ').replace(/\|/g, '/'), max);

export const missingOf = (verdict: AcceptVerdict): Criterion[] => verdict.criteria.filter((c) => c.status !== 'met');

export function routeOf(verdict: AcceptVerdict): Route {
  if (verdict.overall === 'pass') return 'pass';
  const missing = missingOf(verdict);
  if (verdict.overall === 'fail' || missing.length === 0 || missing.some((c) => c.provider === 'team')) return 'team';
  if (missing.some((c) => c.provider === 'owner')) return 'owner';
  return 'partner';
}

/** One plain line per missing item, for a note or a waiting reason. */
export const missingLine = (c: Criterion): string =>
  `- ${cell(c.criterion, 200)}: ${cell(c.needed || STATUS_TEXT[c.status], 300)} (${PROVIDER_TEXT[c.provider]})`;

/** The missing items a route is about: the team gets what it can fix, the owner and the partner get their own. */
export function linesFor(verdict: AcceptVerdict, route: Route): string[] {
  const missing = missingOf(verdict);
  const mine = route === 'team'
    ? missing.filter((c) => c.provider === 'team' || c.status === 'not_met')
    : route === 'owner' ? missing.filter((c) => c.provider === 'owner') : missing.filter((c) => c.provider === 'partner');
  const lines = (mine.length ? mine : missing).slice(0, 10).map(missingLine);
  return lines.length ? lines : [`- ${cell(verdict.summary || 'Không đọc được tiêu chí nào.', 300)}`];
}

/** The comment the requester reads: what is met with its evidence, then what is missing, what is needed and from whom. */
export function verdictTable(verdict: AcceptVerdict): string {
  const met = verdict.criteria.filter((c) => c.status === 'met');
  const missing = missingOf(verdict);
  const lines = ['**AI kiểm tra nghiệm thu**', '', `**Đã đạt (${met.length})**`];
  if (met.length) {
    lines.push('', '| # | Tiêu chí | Bằng chứng |', '|---|---|---|');
    lines.push(...met.map((c, i) => `| ${i + 1} | ${cell(c.criterion, 200)} | ${cell(c.evidence, 400) || '—'} |`));
  } else lines.push('Chưa có tiêu chí nào có bằng chứng đạt.');
  lines.push('', `**Còn thiếu (${missing.length})**`);
  if (missing.length) {
    lines.push('', '| # | Tiêu chí | Tình trạng | Cần chứng cứ gì | Ai cung cấp |', '|---|---|---|---|---|');
    lines.push(...missing.map((c, i) =>
      `| ${i + 1} | ${cell(c.criterion, 200)} | ${STATUS_TEXT[c.status]} | ${cell(c.needed, 300) || '—'} | ${PROVIDER_TEXT[c.provider]} |`));
  } else lines.push('Không còn gì thiếu.');
  lines.push('', `**Kết luận:** ${VERDICT_TEXT[verdict.overall]}. ${cell(verdict.summary, 600)}`.trimEnd());
  return lines.join('\n');
}

/** Added under the table when only the requester can confirm what is missing. */
export function partnerAsk(verdict: AcceptVerdict): string {
  return [
    'Các tiêu chí còn lại chỉ người gửi xác nhận được. Nhờ anh/chị kiểm tra và trả lời ngay tại đây:',
    ...linesFor(verdict, 'partner'),
    'Nếu tất cả đều đạt, anh/chị bấm Nghiệm thu; nếu có điểm chưa đạt, anh/chị bấm Mở lại và ghi rõ.',
  ].join('\n');
}
