import { invalid } from '../env';
import { criteriaOf } from '../evidenceItems';
import type { AcceptFormDto } from '../shared';
import { ACCEPT_GATE_KEY, currentCheck } from './acceptGate';
import { EVIDENCE_ACCEPT_KEY, liveEvidence } from './autoEvidence';
import type { Ctx } from './context';
import { proofMode } from './deliverProof';
import { loadRow } from './requests';
import { getSetting } from './settings';
import { PARTNER_GATE_KEY } from './siteCheck';

/**
 * RT-1440 (ADR 0154): what the acceptance form asks for, so the web shows one field per piece of information (each
 * criterion, the place where it was checked, a reason per AI line still open, the partner_check confirmation) instead
 * of one free-text note, plus the evidence the hub gathered for the delivery. Read-only: nothing is stored.
 */
export const ACCEPT_REASON_MIN = 10;
const PLACE = /^\s*N(?:ơ|o)i ki(?:ể|e)m tra\s*:\s*(.+)$/im;

/** The place named in the verification ("Nơi kiểm tra: …"), '' when it names none. */
export function placeOf(verification: string): string {
  const match = PLACE.exec(verification);
  return (match?.[1] ?? '').trim().slice(0, 300);
}

export async function acceptForm(ctx: Ctx, id: number): Promise<AcceptFormDto> {
  const row = await loadRow(ctx, id);
  if (row.status !== 'delivered') throw invalid('Chỉ nghiệm thu được yêu cầu đang chờ nghiệm thu (đã bàn giao).');
  const [aiSetting, partnerSetting, evidenceSetting, check, evidence] = await Promise.all([
    getSetting(ctx.env, ACCEPT_GATE_KEY), getSetting(ctx.env, PARTNER_GATE_KEY), getSetting(ctx.env, EVIDENCE_ACCEPT_KEY),
    currentCheck(ctx.env, id), liveEvidence(ctx.env, id, Date.now()),
  ]);
  if (!evidence) throw invalid('Yêu cầu chưa có lần bàn giao nào.');
  const aiGate = proofMode(aiSetting);
  const partnerGate = proofMode(partnerSetting);
  const partnerCheck = String(row.partner_check ?? '').trim();
  return {
    criteria: criteriaOf(String(row.acceptance_criteria ?? '')),
    place: placeOf(String(row.verification ?? '')),
    open_lines: aiGate === 'off' ? [] : check.failing.map((f) => ({ line: f.line, criterion: f.criterion, needed: f.needed })),
    no_verdict: aiGate !== 'off' && check.state === 'failed',
    check_id: check.id,
    ai_gate: aiGate,
    partner_check: partnerGate === 'off' ? '' : partnerCheck,
    partner_gate: partnerGate,
    reason_min: ACCEPT_REASON_MIN,
    evidence,
    evidence_accept: evidenceSetting.trim().toLowerCase() !== 'off',
  };
}
