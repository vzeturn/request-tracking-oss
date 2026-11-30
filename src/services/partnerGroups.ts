import { escapeRegExp, internalDomains, legacySystemNames } from '../deployment';
import type { Env } from '../env';
import { PARTNER_GROUPS } from './verifiers';
import { autoCheckable, evidenceLine, runHttpVerifier, type VerifierRow } from './verifierRun';

/**
 * RT-1050 slices B+C (ADR 0127): classify the steps of a partner_check into the eight groups of the verifier registry
 * and refuse a delivery that leaves to a person what a registered verifier can check.
 * Classification is deterministic keyword matching on accent-folded text; a step that names a legal, business or
 * personal-account matter is always left to the person (group 0).
 */

// Strong: legal, business or personal-account matters are always the person's, whatever else the step names.
const HUMAN_ONLY = /ky ten|phap ly|hop dong|quyet dinh kinh doanh|tai khoan ca nhan|legal|signature|contract/;
// A bare approval ('phê duyệt', sign-off) is not strong: it follows the group of what is approved, else stays with the person.

const fold = (text: string): string => text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd');

/** Group 5 names the legacy systems of the deployment (var LEGACY_SYSTEM_NAMES) besides "hệ thống cũ". */
const legacyPattern = (legacy: readonly string[]): RegExp =>
  new RegExp([...legacy.map((name) => `\\b${escapeRegExp(fold(name))}\\b`), 'he thong cu\\b'].join('|'));

const groupPatterns = (legacy: readonly string[]): Array<[number, RegExp]> => [
  [1, /\bmay in\b(?!\s+an\b)|\bin (hoa don|tem|phieu|order)\b|\bin bill\b|\bin bep\b|printer|\bket tien\b|cash drawer|man hinh khach|customer display|may pda|\bpda (that|cam tay)|ngoai vi|peripheral/],
  [2, /testflight|play store|google play|push notif|thong bao day|\botp\b|\bsms\b|app di dong|may that|real device|\bios\b|android/],
  [3, /\be-?mail\b|thu dien tu|\bhop thu\b|inbox|gmail|\bmail\b|outlook/],
  [4, /on-?prem|may windows|windows server|\biis\b|windows service|dich vu windows|cai dat agent|agent tren may/],
  [5, legacyPattern(legacy)],
  [6, /\bgiao dien\b|\bthiet ke (giao dien|mau|figma)|\bdesign (review|mockup)|\bui\/ux\b|\bui (moi|cu|dep)\b|\bbo cuc\b|\blayout\b|\bmau sac\b/],
  [7, /vnpt|misa|cong ben thu ba|third[- ]party gateway|nha cung cap hoa don/],
  [8, /xac thuc (2|hai) (lop|buoc|yeu to)|authenticator|\bmfa\b|\b2fa\b|cloudflare access|dang nhap.*(xac thuc|access|tin cay)|trusted device|may tin cay/],
];

export interface StepClass { step: string; group: number }

/** Split a partner_check into steps (lines, numbered items, bullets, semicolons) and classify each; group 0 = person only. */
export function classifySteps(partnerCheck: string, legacy: readonly string[] = []): StepClass[] {
  const patterns = groupPatterns(legacy);
  const steps = partnerCheck.split(/\n+|;\s+|(?:^|\s)\d+[.)]\s+/).map((s) => s.replace(/^[-*•]\s*/, '').trim()).filter((s) => s.length > 0);
  return steps.map((step) => {
    const text = fold(step);
    // "chữ ký" (signature) vs "chu kỳ" (cycle) fold to the same text: decide on the accented original; unaccented input keeps "chu ky".
    const signature = /chữ ký/i.test(step) || (step.toLowerCase() === text && /\bchu ky\b/.test(text));
    if (signature || HUMAN_ONLY.test(text)) return { step, group: 0 };
    const hit = patterns.find(([, pattern]) => pattern.test(text));
    return { step, group: hit ? hit[0] : 0 };
  });
}

export interface AutoVerified { partnerCheck: string; evidence: string }

/** Every group a step names (a step can span several), none when it is a legal/business/personal matter. */
function groupsOfStep(step: string, legacy: readonly string[]): number[] {
  const { group } = classifySteps(step, legacy)[0] ?? { group: 0 };
  if (group === 0) return [];
  const text = fold(step);
  return groupPatterns(legacy).filter(([, pattern]) => pattern.test(text)).map(([g]) => g);
}

/**
 * Run the verifiers of every group a step falls into (http ones run in the hub). A group is done only when every verifier
 * of it passes; its steps leave the partner_check when all their groups are done, and the evidence is returned. A group with
 * a verifier that cannot run or fails is refused (409 AUTO_CHECKABLE) with how to call it. Groups with no verifier stay with the person.
 */
export async function autoVerify(env: Env, projectId: string, partnerCheck: string): Promise<AutoVerified> {
  if (partnerCheck.trim() === '') return { partnerCheck, evidence: '' };
  const legacy = legacySystemNames(env);
  const steps = classifySteps(partnerCheck, legacy).map((s) => ({ step: s.step, groups: groupsOfStep(s.step, legacy) }));
  const groups = [...new Set(steps.flatMap((s) => s.groups))];
  if (groups.length === 0) return { partnerCheck, evidence: '' };
  const marks = groups.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT partner_group, name, invocation, target, evidence_kinds FROM verifiers WHERE project_id = ? AND partner_group IN (${marks}) ORDER BY partner_group, name`,
  ).bind(projectId, ...groups).all<VerifierRow>();
  const internal = internalDomains(env);
  const withVerifier = groups.filter((g) => results.some((v) => v.partner_group === g));
  const outcomes = await Promise.all(withVerifier.map(async (group) => {
    const rows = results.filter((v) => v.partner_group === group);
    return { group, rows, runs: await Promise.all(rows.map((row) => runHttpVerifier(row, internal))) };
  }));
  const failures = outcomes.filter((o) => o.runs.some((r) => !r.passed)).flatMap((o) => o.rows.map((v, i) =>
    `- nhóm ${o.group} (${PARTNER_GROUPS[o.group as keyof typeof PARTNER_GROUPS]}): bộ kiểm "${v.name}" qua ${v.invocation} -> ${v.target}, ` +
    `trả bằng chứng ${v.evidence_kinds}. ${o.runs[i]?.passed ? 'Đạt.' : (o.runs[i]?.log ?? '')}`));
  if (failures.length > 0) throw autoCheckable(failures.join('\n'));
  const done = new Set(outcomes.map((o) => o.group));
  const remaining = steps.filter((s) => s.groups.length === 0 || s.groups.some((g) => !done.has(g))).map((s) => s.step).join('\n');
  return { partnerCheck: remaining, evidence: outcomes.flatMap((o) => o.runs.map(evidenceLine)).join('\n') };
}
