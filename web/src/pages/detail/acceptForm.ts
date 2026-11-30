import type { AcceptFormDto, AttachmentDto, AutoEvidenceDto } from '@shared';
import type { Key, Vars } from '../../i18n';

/**
 * The acceptance form as data (RT-1440, ADR 0154): one field per piece of information the accept needs (where it was
 * checked, a "met" tick and a note per criterion, a reason per AI line still open, the on-site confirmation, screenshots)
 * and the rules the server applies, so the form can say what is missing before anything is sent.
 */

export interface CriterionCheck { met: boolean; note: string }
export interface AcceptDraft {
  place: string;
  checks: CriterionCheck[];
  /** AI line -> why it is accepted anyway. */
  waivers: Record<number, string>;
  waiverReason: string;
  confirmation: string;
  note: string;
  files: AttachmentDto[];
}
export interface AcceptProblem { key: Key; vars?: Vars }
export interface AcceptPayload {
  action: 'accept';
  note: string;
  waivers?: { line: number; reason: string }[];
  waiver_reason?: string;
  partner_confirmation?: string;
  attachment_ids?: string[];
}

export const PLACE_MIN = 3;
/** The server keeps an action note to this many characters. */
export const NOTE_MAX = 5000;

export const acceptFieldId = (field: string): string => `acc-${field.replace(/[^a-z0-9]+/gi, '-')}`;

export function initialAcceptDraft(form: AcceptFormDto): AcceptDraft {
  return {
    place: form.place, checks: form.criteria.map(() => ({ met: false, note: '' })), waivers: {},
    waiverReason: '', confirmation: '', note: '', files: [],
  };
}

const short = (text: string, min: number): boolean => text.trim().length < min;

/** The accept note: the place, then every criterion with its tick and note, then the on-site confirmation and the rest. */
export function acceptNote(form: AcceptFormDto, draft: AcceptDraft): string {
  const lines = [`Nơi kiểm tra: ${draft.place.trim()}`];
  if (form.criteria.length > 0) {
    lines.push('Tiêu chí:');
    form.criteria.forEach((criterion, index) => {
      const check = draft.checks[index];
      const note = check?.note.trim() ?? '';
      lines.push(`${index + 1}. ${criterion}: ${check?.met ? 'đạt' : 'chưa đánh dấu đạt'}${note ? ` — ${note}` : ''}`);
    });
  }
  if (draft.confirmation.trim()) lines.push(`Phần cần kiểm tra tại chỗ: ${draft.confirmation.trim()}`);
  if (draft.note.trim()) lines.push(draft.note.trim());
  return lines.join('\n');
}

/**
 * What the form still lacks, by field, in the order the form reads: place, crit.<index>, waiver.<line>, waiver_reason,
 * confirmation, note. A gate in "flag" mode asks for nothing (the server only logs it); "off" hides it.
 */
export function acceptProblems(form: AcceptFormDto, draft: AcceptDraft): Map<string, AcceptProblem> {
  const out = new Map<string, AcceptProblem>();
  if (short(draft.place, PLACE_MIN)) out.set('place', { key: 'acc.needPlace', vars: { n: PLACE_MIN } });
  form.criteria.forEach((_, index) => {
    if (!draft.checks[index]?.met) out.set(`crit.${index}`, { key: 'acc.needMet' });
  });
  if (form.ai_gate === 'refuse') {
    for (const open of form.open_lines) {
      if (short(draft.waivers[open.line] ?? '', form.reason_min)) out.set(`waiver.${open.line}`, { key: 'acc.needReason', vars: { n: form.reason_min } });
    }
    if (form.no_verdict && short(draft.waiverReason, form.reason_min)) out.set('waiver_reason', { key: 'acc.needReason', vars: { n: form.reason_min } });
  }
  if (form.partner_check && form.partner_gate === 'refuse' && short(draft.confirmation, form.reason_min)) {
    out.set('confirmation', { key: 'acc.needConfirm', vars: { n: form.reason_min } });
  }
  if (acceptNote(form, draft).length > NOTE_MAX) out.set('note', { key: 'acc.tooLong', vars: { n: NOTE_MAX } });
  return out;
}

/** The body of POST /requests/:id/actions for this accept. */
export function acceptPayload(form: AcceptFormDto, draft: AcceptDraft): AcceptPayload {
  const waivers = form.open_lines.flatMap((open) => {
    const reason = (draft.waivers[open.line] ?? '').trim();
    return reason.length >= form.reason_min ? [{ line: open.line, reason }] : [];
  });
  const waiverReason = draft.waiverReason.trim();
  const confirmation = draft.confirmation.trim();
  return {
    action: 'accept', note: acceptNote(form, draft),
    ...(waivers.length > 0 ? { waivers } : {}),
    ...(waiverReason ? { waiver_reason: waiverReason } : {}),
    ...(confirmation ? { partner_confirmation: confirmation } : {}),
    ...(draft.files.length > 0 ? { attachment_ids: draft.files.map((f) => f.id) } : {}),
  };
}

/**
 * Owner's one-button accept: every field the gates ask for is filled with a stated owner decision, so the owner adds
 * no evidence. The server still applies its rules (it receives the same payload as the manual form).
 */
export function ownerAcceptAllDraft(form: AcceptFormDto, owner: string): AcceptDraft {
  const why = `Chủ dự án (${owner}) nghiệm thu bằng một nút, chấp nhận không bổ sung chứng cứ.`;
  return {
    place: form.place.trim().length >= PLACE_MIN ? form.place : 'Chủ dự án nghiệm thu tại hệ thống RT',
    checks: form.criteria.map(() => ({ met: true, note: '' })),
    waivers: Object.fromEntries(form.open_lines.map((open) => [open.line, why])),
    waiverReason: form.no_verdict ? why : '',
    confirmation: form.partner_check ? why : '',
    note: why, files: [],
  };
}

/** How many of the needed evidence items are there ("na" items are not needed). */
export function evidenceCount(evidence: AutoEvidenceDto): { done: number; total: number } {
  const needed = evidence.items.filter((i) => i.state !== 'na');
  return { done: needed.filter((i) => i.state === 'ok').length, total: needed.length };
}
