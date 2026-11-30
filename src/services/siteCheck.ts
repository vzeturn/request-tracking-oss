import { invalid, type Actor, type Env } from '../env';
import type { AcceptReviewDto } from '../shared';
import { splitCriteria } from './criteriaCoverage';
import { proofMode } from './deliverProof';
import { getSetting } from './settings';

/**
 * RT-1419: work that can only be tried at the store, the hotel or on a real device goes through partner_check.
 * Setting `partner_check_gate`: "refuse" (default), "flag" (let through, log an event) or "off".
 *  - deliver: a criterion that is site/device-only (its own words, or the latest AI check marked it "external") needs a
 *    partner_check saying who tries what, where; the request then waits in delivered for that person.
 *  - accept: a request whose partner_check nobody confirmed is not accepted by the system (auto-accept, the AI
 *    acceptor), and a person accepting it writes who checked what (`partner_confirmation`, else the note).
 */
export const PARTNER_GATE_KEY = 'partner_check_gate';
const CONFIRM_MIN = 10;

export interface GateEvent { kind: string; detail: string }

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);
/** Lower case without diacritics (đ → d), so "tại chỗ" and "tai cho" read the same. */
const fold = (text: string): string => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase();

/** Wording of a criterion that only a person on site or with the real hardware can check (folded text). */
const SITE_ONLY = [
  /\b(tai|o) (cua hang|site|khach san|nha hang|chi nhanh|resort|diem ban)\b/,
  /\btai cho\b/, /\bon[- ]?site\b/, /\bon[- ]?prem/, /\bpos win\b/,
  /\b(thiet bi|may|may in|dien thoai|pda|may pos|may chu) that\b/,
  /\b(real|physical) (device|printer|hardware|phone|terminal)\b/,
  /\bat the (store|hotel|site|restaurant|shop)\b/,
];

export const isSiteOnly = (criterion: string): boolean => SITE_ONLY.some((re) => re.test(fold(criterion)));

/** The site/device-only criteria: by their words, plus those the AI check marked "external" (`external`, uncorrected). */
export function siteOnlyCriteria(criteria: string, external: string[] = []): string[] {
  const own = splitCriteria(criteria).map((c) => c.text).filter(isSiteOnly);
  return [...new Set([...own, ...external.map((c) => c.trim()).filter(Boolean)])];
}

export const isSystemActor = (actor: Actor): boolean => actor.id.startsWith('system:') || actor.id.startsWith('ai:');

const mode = async (env: Env) => proofMode(await getSetting(env, PARTNER_GATE_KEY));

/** True when a partner_check still waits for a person, so the system must not accept the request (refuse mode). */
export async function partnerCheckHolds(env: Env, partnerCheck: unknown): Promise<boolean> {
  return String(partnerCheck ?? '').trim() !== '' && (await mode(env)) === 'refuse';
}

/** deliver / confirm_delivery: refuses a site-only criterion without partner_check (or flags it); returns events to log. */
export async function siteCheckGate(env: Env, criteria: string, partnerCheck: string, review: AcceptReviewDto | null): Promise<GateEvent[]> {
  if (partnerCheck.trim()) return [];
  const gate = await mode(env);
  if (gate === 'off') return [];
  const external = (review?.rows ?? []).filter((r) => r.status === 'external' && !r.override).map((r) => r.criterion);
  const site = siteOnlyCriteria(criteria, external);
  if (site.length === 0) return [];
  const message = clip(
    `Tiêu chí chỉ kiểm được tại cửa hàng/thiết bị thật: ${site.map((c) => `"${clip(c, 100)}"`).join('; ')}. ` +
    'Ghi partner_check: ai sẽ thử, thử gì, ở đâu; yêu cầu chờ người đó xác nhận rồi mới nghiệm thu (RT-1419).', 1500,
  );
  if (gate === 'flag') return [{ kind: 'deliver_site_check_missing', detail: message }];
  throw invalid(message, { partner_check: message });
}

export interface PartnerConfirmation { problem: string; events: GateEvent[] }

/** accept: what a pending partner_check still needs from this actor (problem) or the confirmation event to log. */
export async function partnerConfirmation(env: Env, actor: Actor, partnerCheck: string, confirmation: string): Promise<PartnerConfirmation & { mode: string }> {
  const gate = await mode(env);
  const none = { problem: '', events: [], mode: gate };
  if (gate === 'off' || !partnerCheck.trim()) return none;
  if (isSystemActor(actor)) {
    return { ...none, problem: 'Còn phần cần người kiểm tra (partner_check) chưa ai xác nhận: hệ thống không tự nghiệm thu.' };
  }
  if (confirmation.length >= CONFIRM_MIN) {
    return { ...none, events: [{ kind: 'partner_check_confirmed', detail: clip(`${actor.name} xác nhận phần cần kiểm tra: ${confirmation}`, 1000) }] };
  }
  return {
    ...none,
    problem: `Yêu cầu còn phần cần kiểm tra tại chỗ: "${clip(partnerCheck.trim(), 200)}". Khi nghiệm thu, ghi ai đã kiểm tra, kiểm gì và kết quả (ít nhất ${CONFIRM_MIN} ký tự).`,
  };
}
