import type { Env } from '../env';
import { KEPT } from './ownerWaits';
import { getSetting } from './settings';

/**
 * RT-1598 (ADR 0167): the owner's autonomy thresholds for the hub, a JSON setting the owner writes
 * (hub_autonomy_thresholds). Each key names how far the hub may go alone in one area; only acceptance_device_lines
 * changes behaviour in this slice (device, real-data and future-result acceptance lines: self-accept with a post-release
 * watch). A missing, unreadable or expired setting is "no thresholds": every planner then behaves as before RT-1598.
 */

export const THRESHOLDS_KEY = 'hub_autonomy_thresholds';
export const THRESHOLD_KEYS = [
  'acceptance_device_lines', 'test_transactions', 'prod_customer_reads', 'irreversible_customer_data', 'external_messages',
  'vendor_terms', 'account_sessions', 'scope_change', 'spend_cap_vnd_month', 'real_data_lines', 'dev_phase_projects',
] as const;
export type ThresholdKey = (typeof THRESHOLD_KEYS)[number];

/** Device/real-data/future-result acceptance lines: accepted with the evidence at hand, then watched this many days. */
export interface DeviceLines { watchDays: number; autoReopen: boolean }
/**
 * RT-1624 (ADR 0172): what the hub may gather by itself as evidence for a real-data acceptance line. maskedReads: a
 * read-only, masked, logged call of the project's ops tool (prod_customer_reads); demo: a check on the project's
 * registered demo tenant (test_transactions); devPhase: the development-phase rule below. Null when the owner's setting
 * names none of the three.
 */
export interface RealData { maskedReads: boolean; demo: boolean; devPhase: string[] | 'all' | null }
/**
 * Owner 2026-11-29 (development phase): real_data_lines = this rule means a real-data line is accepted as soon as the
 * delivery's gathered evidence is complete, without a masked read or a demo check. dev_phase_projects narrows it to a
 * comma-separated list of project ids ('*' or absent: every project). It ends with the setting's own "until".
 */
export const EVIDENCE_READY_RULE = 'self_accept_when_evidence_ready';
export const MASKED_READS_RULE = 'masked_read_only_logged_no_export';
export const DEMO_ONLY_RULE = 'demo_customer_only';
export interface AutonomyThresholds {
  deviceLines: DeviceLines | null;
  realData: RealData | null;
  values: Partial<Record<ThresholdKey, string | number>>;
  until: string;
}
export const NO_THRESHOLDS: AutonomyThresholds = Object.freeze({ deviceLines: null, realData: null, values: Object.freeze({}), until: '' });

const DEVICE_RULE = /^self_accept_with_(\d{1,2})d_watch(_auto_reopen)?$/;
const MAX_WATCH_DAYS = 30;

function ignored(reason: string): AutonomyThresholds {
  console.warn(JSON.stringify({ event: 'autonomy_thresholds_ignored', reason }));
  return NO_THRESHOLDS;
}

export function parseThresholds(raw: string, now: number): AutonomyThresholds {
  if (!raw.trim()) return NO_THRESHOLDS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return ignored(`not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ignored('not an object');
  const obj = parsed as Record<string, unknown>;
  const until = obj.until === undefined || obj.until === null ? '' : obj.until;
  if (typeof until !== 'string') return ignored('until is not a string');
  if (until) {
    const end = Date.parse(until);
    if (Number.isNaN(end)) return ignored('until is not a date');
    if (end <= now) return NO_THRESHOLDS; // expired: the owner's grant ran out, not an error
  }
  const values: Partial<Record<ThresholdKey, string | number>> = {};
  for (const key of THRESHOLD_KEYS) {
    const v = obj[key];
    if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) values[key] = v;
  }
  const rule = typeof values.acceptance_device_lines === 'string' ? DEVICE_RULE.exec(values.acceptance_device_lines) : null;
  const days = rule ? Number(rule[1]) : 0;
  const deviceLines = rule && days >= 1 && days <= MAX_WATCH_DAYS ? { watchDays: days, autoReopen: Boolean(rule[2]) } : null;
  const maskedReads = values.prod_customer_reads === MASKED_READS_RULE;
  const demo = values.test_transactions === DEMO_ONLY_RULE;
  // Real-data lines ride on the device-line rule (its watch days and auto-reopen): without it there is no rule at all.
  const listed = typeof values.dev_phase_projects === 'string' ? values.dev_phase_projects.split(',').map((p) => p.trim()).filter(Boolean) : [];
  const devPhase = values.real_data_lines !== EVIDENCE_READY_RULE ? null : listed.length === 0 || listed.includes('*') ? 'all' as const : listed;
  const realData = deviceLines && (maskedReads || demo || devPhase) ? { maskedReads, demo, devPhase } : null;
  return { deviceLines, realData, values, until };
}

export async function readThresholds(env: Env, now: number = Date.now()): Promise<AutonomyThresholds> {
  return parseThresholds(await getSetting(env, THRESHOLDS_KEY), now);
}

/**
 * What stays with the owner under the thresholds (brief RT-1598 2a/2c): law, money charged to a real customer, customer
 * personal data, legal in the owner's name, secrets, plus the owner's KEPT list (ADR 0123). Narrower than sensitiveText,
 * which also stops on any mention of money, payment or invoice: a demo bill or a payment screen is a team check.
 */
const HARD_ONLY = new RegExp([
  'luật', 'nghị định', 'thông tư', 'gdpr', 'pdpd', 'bảo vệ dữ liệu', '\\blegal\\b', '\\blaw\\b',
  'real money', 'thẻ tín dụng', 'credit card',
  'dữ liệu cá nhân', 'thông tin cá nhân', 'personal data', '\\bpii\\b', '\\bcccd\\b',
  'căn cước', 'hộ chiếu', 'passport', 'bí mật', 'secret', 'private key', 'khoá riêng', 'khóa riêng',
].join('|'), 'i');
/**
 * RT-1624 (ADR 0172): wording about real customer data or a real customer's money that is not law, identity papers or a
 * secret. With evidence the hub gathered itself (a masked read, the demo tenant) such a line is the hub's to take with a
 * watch; without it the line stays the owner's, as before.
 */
const REAL_DATA = new RegExp([
  'hoàn tiền', 'refund', 'charge (the )?customer', '(trừ|thu|tính) tiền (của )?khách',
  'dữ liệu khách', 'thông tin khách hàng', 'customer data', 'khách thật', 'real (guest|customer)',
  '(folio|hoá đơn|hóa đơn|bill|invoice) (thật|của khách)', 'real (folio|bill|invoice)',
].join('|'), 'i');

/** Always the owner's, whatever the evidence: the KEPT list, law, cards, identity papers and personal data, secrets. */
export const hardOwnerText = (text: string): boolean => KEPT.test(text) || HARD_ONLY.test(text);
/** A real-data line the hub may take once it gathered evidence itself (never one that is also hard owner-only). */
export const realDataText = (text: string): boolean => !hardOwnerText(text) && REAL_DATA.test(text);
export const ownerOnlyText = (text: string): boolean => hardOwnerText(text) || REAL_DATA.test(text);
