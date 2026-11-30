import { sensitiveText } from './acceptWaiverStore';
import { ownerOnlyText, realDataText } from './autonomyThresholds';
import { PHYSICAL } from './ownerWaits';
import { isSiteOnly } from './siteCheck';

/**
 * RT-1521 (ADR 0161): which parts of a delivery still waiting for acceptance the AI hub may take on itself and which
 * need a person. Pure, so the rules are tested apart from the sweep. A line is taken only when it lacks evidence the
 * team gives (provider team), is not about law, money or customer data, needs nobody on site, and the evidence the hub
 * gathered (PR/commit, deploy, post-release watch, tests, work log) is complete; then only on the owner-mode ground.
 * RT-1598 (ADR 0167): with the owner's acceptance threshold in force (proxy), a device/on-site, owner-only or
 * third-party line is the hub's to take with the evidence at hand plus a post-release watch; a line only the partner
 * who filed the request can give goes to that partner; the owner keeps only law, real-customer money, customer personal
 * data, legal and secrets (ownerOnlyText). Without the threshold every rule below is as before.
 * RT-1624 (ADR 0172): a real-data line (real folio or bill, customer data, a customer's refund) is the hub's too, with
 * the same watch, once the hub gathered evidence for this delivery itself (proxy.realData: a masked read-only read of
 * the project's ops tool, or a check on the registered demo tenant). Law, cards, identity papers and secrets never are.
 */

/** The one-tap answers of the question to the owner, in this order (workflow.answerOption acts on them). */
export const SELF_ACCEPT_OPTIONS = ['Nghiệm thu với bằng chứng hiện có', 'Mở lại cho nhóm bổ sung', 'Để tôi tự xem'] as const;

export interface PlanLine { line: number; criterion: string; needed: string; status: string; provider: string }
/** Why a line needs a person: sensitive (law/money/customer data), the AI found it not met, only the partner/owner can give it, on site, gathered evidence not complete, owner mode off. */
export type HumanWhy = 'sensitive' | 'not_met' | 'partner' | 'owner' | 'site' | 'evidence' | 'owner_mode' | 'real_data';
export interface HumanLine extends PlanLine { why: HumanWhy }
/** RT-1598: watch = the hub takes it with a post-release watch; partner = only the filing partner gives it; evidence = not proven yet. */
export type PartnerClass = 'none' | 'auto' | 'human' | 'sensitive' | 'watch' | 'partner' | 'evidence';
/** RT-1598: the owner's device-line threshold in force (hub_autonomy_thresholds), and who filed the request. */
export type RealEvidence = 'masked_read' | 'demo' | 'dev_phase';
/** realData (RT-1624): the evidence for real-data lines the hub gathered itself for this delivery; absent or null: none. */
export interface ProxyInput { watchDays: number; partnerFiled: boolean; realData?: RealEvidence | null }

export interface PlanInput {
  /** The AI check lines still not met (after corrections and waivers). */
  lines: PlanLine[];
  partnerCheck: string;
  /** Every gathered evidence item except the AI check itself is there (or not needed). */
  evidenceReady: boolean;
  /** The current delivery has an AI check with a verdict. */
  hasVerdict: boolean;
  ownerMode: boolean;
  /** Other blockers only a person clears (a partner reply after delivery, a stored check failing). */
  extra: string[];
  /** Absent or null: no thresholds, the rules of RT-1521. Used only while owner mode runs. */
  proxy?: ProxyInput | null;
}

export type SelfAcceptAction = 'accept' | 'accept_watch' | 'to_partner' | 'ask_owner';
export interface SelfAcceptPlan {
  action: SelfAcceptAction; auto: PlanLine[]; human: HumanLine[];
  /** RT-1598: lines the hub takes on the owner's threshold, with a post-release watch of watchDays (0 when none). */
  watch: HumanLine[]; watchDays: number;
  partner: PartnerClass; extra: string[];
}

/** Every non-empty line of the partner_check names the AI or the hub as the one who checks. */
const AI_LINE = /^\s*(?:[-*•]|\d+[.)])?\s*(?:ai hub|hub|trợ lý ai|ai)\b/i;
const aiNamed = (text: string): boolean => {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => AI_LINE.test(l));
};
const onSite = (text: string): boolean => isSiteOnly(text) || PHYSICAL.test(text);

function lineWhy(l: PlanLine, evidenceReady: boolean): HumanWhy | null {
  const text = `${l.criterion} ${l.needed}`;
  if (sensitiveText(text)) return 'sensitive';
  if (l.status === 'not_met') return 'not_met';
  if (l.provider === 'partner' || l.provider === 'owner') return l.provider;
  if (onSite(text)) return 'site';
  if (!evidenceReady) return 'evidence';
  return null;
}

/** RT-1624: real-data wording the hub holds its own evidence for. */
const takenReal = (text: string, proxy: ProxyInput): boolean => !!proxy.realData && realDataText(text);

/** RT-1598: a line under the owner's threshold. watch: the hub takes it with the evidence at hand plus a watch. */
function proxyWhy(l: PlanLine, evidenceReady: boolean, proxy: ProxyInput): { why: HumanWhy; watch: boolean } | null {
  const text = `${l.criterion} ${l.needed}`;
  const real = takenReal(text, proxy);
  if (ownerOnlyText(text) && !real) return { why: 'sensitive', watch: false };
  if (l.status === 'not_met') return { why: 'not_met', watch: false };
  if (real) return evidenceReady ? { why: 'real_data', watch: true } : { why: 'evidence', watch: false };
  const site = onSite(text);
  // A device line is the hub's (2a) even when the partner was named; a partner judgment stays the partner's (2b).
  if (l.provider === 'partner' && proxy.partnerFiled && !site) return { why: 'partner', watch: false };
  if (!evidenceReady) return { why: 'evidence', watch: false };
  const person: HumanWhy | null = site ? 'site' : l.provider === 'partner' || l.provider === 'owner' ? l.provider : null;
  return person ? { why: person, watch: true } : null;
}

function partnerClass(text: string, hasVerdict: boolean, proxy: ProxyInput | null, evidenceReady: boolean): PartnerClass {
  const pc = text.trim();
  if (!pc) return 'none';
  const real = !!proxy && takenReal(pc, proxy);
  if ((proxy ? ownerOnlyText : sensitiveText)(pc) && !real) return 'sensitive';
  if (real) return evidenceReady ? 'watch' : 'evidence';
  const site = onSite(pc);
  if (!proxy) return site || !aiNamed(pc) || !hasVerdict ? 'human' : 'auto';
  if (!site && aiNamed(pc)) return hasVerdict ? 'auto' : 'evidence';
  if (proxy.partnerFiled && !site) return 'partner';
  return evidenceReady ? 'watch' : 'evidence';
}

function actionOf(input: PlanInput, proxy: ProxyInput | null, human: HumanLine[], watch: HumanLine[], partner: PartnerClass): SelfAcceptAction {
  if (!input.ownerMode || input.extra.length > 0) return 'ask_owner';
  // A partner-only line never hides a question that is still the owner's or the team's.
  const toOwner = proxy ? human.filter((h) => h.why !== 'partner') : human;
  if (toOwner.length > 0 || partner === 'human' || partner === 'sensitive' || partner === 'evidence') return 'ask_owner';
  if (human.length > 0 || partner === 'partner') return 'to_partner';
  if (watch.length > 0 || partner === 'watch') return 'accept_watch';
  return 'accept';
}

export function planSelfAccept(input: PlanInput): SelfAcceptPlan {
  const proxy = input.ownerMode ? input.proxy ?? null : null;
  const auto: PlanLine[] = [];
  const human: HumanLine[] = [];
  const watch: HumanLine[] = [];
  for (const l of input.lines) {
    if (proxy) {
      const p = proxyWhy(l, input.evidenceReady, proxy);
      if (!p) auto.push(l);
      else (p.watch ? watch : human).push({ ...l, why: p.why });
      continue;
    }
    const why = lineWhy(l, input.evidenceReady);
    if (why) human.push({ ...l, why });
    else if (input.ownerMode) auto.push(l);
    else human.push({ ...l, why: 'owner_mode' });
  }
  const partner = partnerClass(input.partnerCheck, input.hasVerdict, proxy, input.evidenceReady);
  const action = actionOf(input, proxy, human, watch, partner);
  return { action, auto, human, watch, watchDays: action === 'accept_watch' && proxy ? proxy.watchDays : 0, partner, extra: input.extra };
}

/** Exported so the waiting-owner sweep (RT-1527) reads which reasons a self-accept question lists. */
export const WHY_TEXT: Record<HumanWhy, string> = {
  sensitive: 'luật/tiền/dữ liệu khách: AI hub không tự miễn trừ',
  not_met: 'AI kiểm thấy chưa đạt',
  partner: 'chỉ bên gửi yêu cầu đưa được bằng chứng',
  owner: 'chỉ chủ dự án đưa được bằng chứng',
  site: 'cần người tại chỗ hoặc thiết bị thật',
  evidence: 'bằng chứng tự thu chưa đủ',
  owner_mode: 'chế độ chủ dự án đã hết hạn',
  real_data: 'dữ liệu thật: AI hub nhận theo ngưỡng của chủ với bằng chứng tự thu',
};
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The question to the owner: exactly what needs a person, and what each tap does. */
export function questionText(plan: SelfAcceptPlan, evidence: string): string {
  const parts = [
    ...plan.human.map((h) => `- Dòng ${h.line} "${clip(h.criterion, 160)}": ${clip(h.needed || 'chưa có bằng chứng', 200)} (${WHY_TEXT[h.why]})`),
    ...(plan.partner === 'human' || plan.partner === 'sensitive'
      ? [`- Phần kiểm tra của người (partner_check)${plan.partner === 'sensitive' ? ' [luật/tiền/dữ liệu khách]' : ''}`]
      : plan.partner === 'evidence' ? [`- Phần kiểm tra của người (partner_check): ${WHY_TEXT.evidence}`] : []),
    ...plan.extra.map((e) => `- ${clip(e, 200)}`),
  ];
  const watched = plan.watch.length + (plan.partner === 'watch' ? 1 : 0);
  const taken = (plan.auto.length ? `\nAI hub tự kiểm được ${plan.auto.length} dòng khác.` : '') +
    (watched ? `\nAI hub nhận ${watched} phần thiết bị/dữ liệu thật theo ngưỡng của chủ (bằng chứng hiện có + theo dõi sau phát hành) khi phần trên xong.` : '');
  return clip(
    `AI hub (tự nghiệm thu, RT-1521) chưa tự đóng được lần bàn giao này. Cần chủ dự án xem:\n${parts.join('\n')}${taken}\n${evidence}\n` +
    `"${SELF_ACCEPT_OPTIONS[0]}": nghiệm thu ngay dưới tên bạn. "${SELF_ACCEPT_OPTIONS[1]}": gửi lại nhóm làm. "${SELF_ACCEPT_OPTIONS[2]}": giữ nguyên chờ nghiệm thu.`,
    1990,
  );
}

/** RT-1598: the note to the partner who filed the request, when only they can give what is left (waiting_on partner). */
export function partnerText(plan: SelfAcceptPlan, partnerCheck: string, evidence: string): string {
  const parts = [
    ...plan.human.filter((h) => h.why === 'partner')
      .map((h) => `- Dòng ${h.line} "${clip(h.criterion, 160)}": ${clip(h.needed || 'chưa có bằng chứng', 200)}`),
    ...(plan.partner === 'partner' ? [`- Phần kiểm tra của bên gửi: ${clip(partnerCheck.trim(), 400)}`] : []),
  ];
  const own = plan.auto.length + plan.watch.length;
  return clip(
    `AI hub (thay chủ dự án, RT-1598) đã kiểm phần của nhóm làm; còn phần chỉ bên gửi yêu cầu xác nhận được:\n${parts.join('\n')}` +
    `${own ? `\nAI hub tự kiểm được ${own} dòng khác.` : ''}\n${evidence}\n` +
    'Bấm "Nghiệm thu" khi thấy đạt, hoặc "Mở lại để bổ sung" và ghi rõ điểm chưa đạt.',
    1990,
  );
}
