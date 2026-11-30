import { invalid } from '../env';
import { requestCode } from '../shared';
import { normalizeText } from './autoApprove';
import { ACCEPTANCE, DONE_CLAIM, KEPT, PHYSICAL } from './ownerWaits';

/**
 * A decision ask (RT-0864, ADR 0115): one question put to the AI hub or the owner the way Claude Code's AskUserQuestion
 * does it: a short question and header, 2-4 options with the recommended one first and labelled "(Đề xuất)", each with
 * a one-line description and a risk level, multi-select when the options are not mutually exclusive, and an analysis
 * (what is needed, why, what happens if refused) so the answer takes one look. Pure: validation, defaults and tiering
 * are tested without a database.
 */

export type Risk = 'low' | 'medium' | 'high';
export const RISK_LABELS: Record<Risk, string> = { low: 'Thấp', medium: 'Vừa', high: 'Cao' };
export const RISK_BADGES: Record<Risk, string> = { low: '🟢', medium: '🟡', high: '🔴' };

/** What applying an answer does beyond recording it; options without a value only go back to the session as text. */
export type OptionValue = 'grant_org' | 'grant_project' | 'refuse';
const VALUES: readonly OptionValue[] = ['grant_org', 'grant_project', 'refuse'];

export interface DecisionOption { label: string; description: string; risk: Risk; recommended: boolean; value?: OptionValue }
export interface DecisionAnalysis { need: string; why: string; impactIfNo: string }
export interface DecisionAsk {
  question: string; header: string; options: DecisionOption[]; multiSelect: boolean; analysis: DecisionAnalysis;
}

export const RECOMMENDED_SUFFIX = ' (Đề xuất)';
/** Who answered an ask the hub took itself. */
export const HUB_ANSWERER = 'AI hub';
export type DecisionStatus = 'open' | 'answered' | 'closed';
const MAX_LABEL = 80;

const text = (value: unknown, max: number): string => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** "low"/"medium"/"high" or the Vietnamese "Thấp"/"Vừa"/"Cao" (any case or accent spelling); anything else is invalid. */
export function parseRisk(value: unknown): Risk | null {
  const raw = normalizeText(String(value ?? '')).trim();
  if (raw === 'low' || raw === 'thấp' || raw === 'thap') return 'low';
  if (raw === 'medium' || raw === 'vừa' || raw === 'vua' || raw === 'trung bình') return 'medium';
  if (raw === 'high' || raw === 'cao') return 'high';
  return null;
}

/** The label without a "(Đề xuất)" the session may have typed itself; the card adds it to the recommended one. */
const bareLabel = (label: string): string => label.replace(/\s*\((đề xuất|recommended|khuyến nghị)\)\s*$/iu, '').trim();

/**
 * Options from a tool call, plain strings (backward compatible: the first is the proposal by convention) or objects
 * {label, description, risk, recommended}. Returns null when none were given. Exactly one option ends up recommended and
 * it is moved first; 2-4 distinct labels of at most 80 characters.
 */
export function parseOptionsInput(value: unknown): DecisionOption[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw invalid('Phương án trả lời không hợp lệ.', { options: 'Đưa một danh sách 2–4 phương án.' });
  const options = value.map((item): DecisionOption => {
    if (item !== null && typeof item === 'object') {
      const raw = item as Record<string, unknown>;
      const risk = raw.risk === undefined ? 'medium' : parseRisk(raw.risk);
      if (!risk) throw invalid('Mức rủi ro không hợp lệ.', { options: 'risk là low/medium/high hoặc Thấp/Vừa/Cao.' });
      const given = text(raw.value, 20);
      return {
        label: bareLabel(text(raw.label, 200)), description: text(raw.description, 200), risk,
        recommended: raw.recommended === true, ...(VALUES.includes(given as OptionValue) ? { value: given as OptionValue } : {}),
      };
    }
    return { label: bareLabel(text(item, 200)), description: '', risk: 'medium', recommended: false };
  }).filter((option) => option.label !== '');
  const labels = options.map((option) => option.label);
  if (options.length < 2 || options.length > 4 || labels.some((label) => label.length > MAX_LABEL) || new Set(labels).size !== labels.length) {
    throw invalid('Phương án trả lời không hợp lệ.', { options: 'Đưa 2–4 phương án khác nhau, mỗi phương án tối đa 80 ký tự.' });
  }
  if (options.filter((option) => option.recommended).length > 1) {
    throw invalid('Chỉ một phương án được đánh dấu đề xuất.', { options: 'Đánh dấu recommended cho đúng một phương án.' });
  }
  const pick = Math.max(options.findIndex((option) => option.recommended), 0);
  const chosen = options[pick];
  if (!chosen) throw invalid('Thiếu phương án.', { options: 'Đưa 2–4 phương án.' });
  const recommended = { ...chosen, recommended: true };
  return [recommended, ...options.filter((_, index) => index !== pick).map((option) => ({ ...option, recommended: false }))];
}

/** The recommended option: always first and always present in a validated ask. */
export function recommendedOf(ask: DecisionAsk): DecisionOption {
  const first = ask.options[0];
  if (!first) throw invalid('Thiếu phương án.', { options: 'Đưa 2–4 phương án.' });
  return first;
}

/** Checks a whole ask; throws with the field at fault. */
export function validateAsk(ask: DecisionAsk): DecisionAsk {
  const question = text(ask.question, 300);
  if (question.length < 5) throw invalid('Câu hỏi quá ngắn.', { question: 'Nêu câu hỏi (5–300 ký tự).' });
  const options = parseOptionsInput(ask.options);
  if (!options) throw invalid('Thiếu phương án.', { options: 'Đưa 2–4 phương án.' });
  const analysis = {
    need: text(ask.analysis?.need, 300), why: text(ask.analysis?.why, 300), impactIfNo: text(ask.analysis?.impactIfNo, 300),
  };
  if (!analysis.need || !analysis.why || !analysis.impactIfNo) {
    throw invalid('Thiếu phân tích.', { analysis: 'Nêu cần gì, vì sao, và ảnh hưởng nếu không cấp.' });
  }
  return { question, header: text(ask.header, 40) || 'Cần quyết định', options, multiSelect: ask.multiSelect === true, analysis };
}

/** A wait whose question is about a permission or an access (a role, a grant, a console, a repo), not any other decision. */
const ACCESS = /(?<![\p{L}\p{N}])(cấp quyền|quyền|truy cập|phân quyền|vai trò|access|permission|permissions|grant|role|scope)(?![\p{L}\p{N}])/u;
export const isAccessTopic = (value: string): boolean => ACCESS.test(normalizeText(value));

export interface AccessAskInput {
  requestId: number; missing: string[]; why: string; projectId: string; ownerTier: boolean; options?: DecisionOption[] | null;
  impactIfNo?: string; multiSelect?: boolean;
}

/**
 * The ask for a missing permission. Without options from the session the hub offers: grant for the whole organisation
 * (Đề xuất within the hub's autonomy, RT-0704), grant for this project only (Đề xuất when the owner decides), or refuse. Risks rise one step when the ask is outside the hub's
 * autonomy (the owner decides it because it touches money, law, customer data, passwords or secrets).
 */
export function accessAsk(input: AccessAskInput): DecisionAsk {
  const code = requestCode(input.requestId);
  const missing = input.missing.join(', ');
  const org: DecisionOption = {
    label: 'Cấp cho cả tổ chức', description: 'Một lần cấp dùng cho mọi dự án cùng tổ chức, không phải xin lại.',
    risk: input.ownerTier ? 'high' : 'medium', recommended: !input.ownerTier, value: 'grant_org',
  };
  const project: DecisionOption = {
    label: text(`Chỉ dự án ${input.projectId}`, MAX_LABEL), description: 'Cấp hẹp cho dự án này; dự án khác cần thì xin lại.',
    risk: input.ownerTier ? 'medium' : 'low', recommended: input.ownerTier, value: 'grant_project',
  };
  const refuse: DecisionOption = {
    label: 'Không cấp', description: 'Bỏ phần cần quyền này; AI làm phần còn lại và ghi rõ phần bỏ.',
    risk: 'medium', recommended: false, value: 'refuse',
  };
  // Least privilege when the owner decides: the narrow grant leads; the hub keeps the org-wide default (RT-0704).
  const options: DecisionOption[] = input.options ?? (input.ownerTier ? [project, org, refuse] : [org, project, refuse]);
  return validateAsk({
    question: `Cấp cho trợ lý AI: ${missing}?`,
    header: 'Cấp quyền',
    options,
    multiSelect: input.multiSelect === true,
    analysis: {
      need: missing,
      why: input.why,
      impactIfNo: input.impactIfNo || `${code} dừng ở phần cần quyền này; AI chỉ làm được phần còn lại.`,
    },
  });
}

/**
 * What only the owner decides (CLAUDE policy, the same list owner mode keeps — ownerWaits.ts KEPT): new money spend,
 * legal or contract acts in the owner's name, irreversible customer-data operations without a verified backup,
 * every password, printing or committing secrets. Everything else is within the AI hub's autonomy.
 */
export const KEPT_MORE = /(in bí mật|in ra bí mật|in khoá|lộ khoá|commit bí mật|print secret|print the secret|commit secret|echo secret|drop database|drop table|truncate|wipe|purge|xoá hàng loạt|xoá toàn bộ|mua gói|purchase|paid plan|upgrade plan|contract|legal|on behalf of)/u;

export type Tier = 'hub' | 'owner';
export interface TierDecision { tier: Tier; reason: string }

export function tierOf(ask: DecisionAsk, context: string, paused: boolean): TierDecision {
  if (paused) return { tier: 'owner', reason: 'AI tự quyết đang tạm dừng trên toàn hệ thống' };
  const all = normalizeText([context, ask.question, ask.analysis.need, ask.analysis.why, ...ask.options.map((o) => `${o.label} ${o.description}`)].join('\n'));
  const kept = KEPT.exec(all) ?? KEPT_MORE.exec(all);
  if (kept) return { tier: 'owner', reason: `chạm "${(kept[1] ?? kept[0]).trim()}", việc chỉ chủ dự án quyết` };
  // A step only a person on site can do, and whether the work is done, are not decisions the hub can take (RT-0937, RT-0793).
  const physical = PHYSICAL.exec(all);
  if (physical) return { tier: 'owner', reason: `cần người thật làm ("${physical[0].trim()}")` };
  if (ACCEPTANCE.test(all)) return { tier: 'owner', reason: 'nghiệm thu là việc của chủ dự án' };
  const recommended = recommendedOf(ask);
  // "Đã cấp, làm tiếp" claims the owner already did something in the real world: the hub cannot say that for them (RT-0793).
  if (DONE_CLAIM.test(recommended.label)) return { tier: 'owner', reason: 'phương án đề xuất cần người thật làm trước' };
  return { tier: 'hub', reason: `trong quyền tự quyết của AI hub, rủi ro ${RISK_LABELS[recommended.risk].toLowerCase()}` };
}
