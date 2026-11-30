import { requestCode } from '../shared';
import {
  HUB_ANSWERER, RECOMMENDED_SUFFIX, RISK_BADGES, RISK_LABELS, type DecisionAsk, type DecisionStatus, type Tier,
} from '../services/decisionAsk';

/**
 * The decision card (RT-0864, ADR 0115): one Discord message per permission ask, AskUserQuestion-style and compact.
 * One accent colour, a short glyph title, each option a one-tap button (the recommended one primary and labelled
 * "(Đề xuất)") or, for a multi-select ask, a string select; "Khác…" opens a modal for free text. Risks are badges
 * (🟢 Thấp / 🟡 Vừa / 🔴 Cao); the analysis is three short fields. Once answered the same message is edited to a
 * collapsed "✓ Đã chọn" line with no buttons: no second message. Pure, so the JSON is snapshot-tested.
 */

/** Shortens text to `max` characters, marking the cut with an ellipsis. */
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export const DECISION_ACCENT = 0x7c5cff;
export interface DecisionCardInput {
  id: number; requestId: number; ask: DecisionAsk; status: DecisionStatus; tier: Tier; tierReason: string;
  answer: string; answeredBy: string; publicUrl: string;
}

/** custom_id of a decision component: dq:<ask>:o:<index> (option), dq:<ask>:s (select), dq:<ask>:x (Khác…); modal dqm:<ask>. */
export type DecisionPress =
  | { kind: 'option'; askId: number; index: number }
  | { kind: 'select'; askId: number }
  | { kind: 'other'; askId: number }
  | { kind: 'modal'; askId: number };

export function decisionCustomId(press: DecisionPress): string {
  switch (press.kind) {
    case 'option': return `dq:${press.askId}:o:${press.index}`;
    case 'select': return `dq:${press.askId}:s`;
    case 'other': return `dq:${press.askId}:x`;
    case 'modal': return `dqm:${press.askId}`;
  }
}

export function parseDecisionId(customId: string): DecisionPress | null {
  const modal = /^dqm:(\d{1,12})$/.exec(customId);
  if (modal) return { kind: 'modal', askId: Number(modal[1]) };
  const match = /^dq:(\d{1,12}):(o|s|x)(?::(\d))?$/.exec(customId);
  if (!match) return null;
  const askId = Number(match[1]);
  if (match[2] === 'o') return match[3] === undefined ? null : { kind: 'option', askId, index: Number(match[3]) };
  if (match[3] !== undefined) return null;
  return match[2] === 's' ? { kind: 'select', askId } : { kind: 'other', askId };
}

const shown = (label: string, recommended: boolean): string => clip(`${label}${recommended ? RECOMMENDED_SUFFIX : ''}`, 80);
const link = (input: DecisionCardInput) => ({ type: 2, style: 5, label: 'Mở web', url: `${input.publicUrl}/r/${input.requestId}` });

function openComponents(input: DecisionCardInput): unknown[] {
  const { ask, id } = input;
  const choices = ask.multiSelect
    ? [{
      type: 3,
      custom_id: decisionCustomId({ kind: 'select', askId: id }),
      placeholder: 'Chọn một hoặc nhiều phương án',
      min_values: 1,
      max_values: ask.options.length,
      options: ask.options.map((option, index) => ({
        label: shown(option.label, option.recommended),
        value: String(index),
        description: clip(`${RISK_LABELS[option.risk]} · ${option.description || '—'}`, 100),
        emoji: { name: RISK_BADGES[option.risk] },
      })),
    }]
    : ask.options.map((option, index) => ({
      type: 2,
      style: option.recommended ? 1 : 2,
      label: shown(option.label, option.recommended),
      emoji: { name: RISK_BADGES[option.risk] },
      custom_id: decisionCustomId({ kind: 'option', askId: id, index }),
    }));
  return [
    { type: 1, components: choices },
    { type: 1, components: [{ type: 2, style: 2, label: 'Khác…', custom_id: decisionCustomId({ kind: 'other', askId: id }) }, link(input)] },
  ];
}

/** The message body (embeds + components) for the ask in its current state. */
export function decisionMessage(input: DecisionCardInput): Record<string, unknown> {
  const { ask } = input;
  const code = requestCode(input.requestId);
  const url = `${input.publicUrl}/r/${input.requestId}`;
  if (input.status === 'open') {
    const lines = ask.options.map((option) =>
      `${RISK_BADGES[option.risk]} ${RISK_LABELS[option.risk]} · **${option.label}**${option.recommended ? RECOMMENDED_SUFFIX : ''}${option.description ? ` — ${option.description}` : ''}`);
    return {
      embeds: [{
        title: clip(`◆ Cần quyết định · ${ask.header}`, 250),
        url,
        description: clip([`**${ask.question}**`, ...lines].join('\n'), 4000),
        color: DECISION_ACCENT,
        fields: [
          { name: 'Cần gì', value: clip(ask.analysis.need, 1000), inline: true },
          { name: 'Vì sao', value: clip(ask.analysis.why, 1000), inline: true },
          { name: 'Nếu không cấp', value: clip(ask.analysis.impactIfNo, 1000), inline: true },
        ],
        footer: { text: `${code} · trả lời một chạm${ask.multiSelect ? ' · chọn được nhiều' : ''}` },
      }],
      components: openComponents(input),
    };
  }
  const byHub = input.answeredBy === HUB_ANSWERER;
  const title = input.status === 'closed'
    ? `✓ Đã xử lý · ${ask.header}`
    : byHub ? `✦ AI hub đã tự quyết · ${ask.header}` : `✓ Đã chọn · ${ask.header}`;
  const line = input.status === 'closed'
    ? `✓ ${input.answer || 'Câu hỏi đã được trả lời nơi khác.'}`
    : byHub ? `AI hub tự chọn: **${input.answer}** vì ${input.tierReason}.` : `✓ Đã chọn: **${input.answer}**`;
  return {
    embeds: [{
      title: clip(title, 250),
      url,
      description: clip(`${ask.question}\n${line}`, 4000),
      color: DECISION_ACCENT,
      footer: { text: input.answeredBy && !byHub ? `${code} · ${input.answeredBy}` : code },
    }],
    components: [],
  };
}

/** The "Khác…" modal: one free-text answer. */
export function decisionModal(askId: number, header: string): Record<string, unknown> {
  return {
    type: 9,
    data: {
      custom_id: decisionCustomId({ kind: 'modal', askId }),
      title: clip(`Khác… · ${header}`, 45),
      components: [{
        type: 1,
        components: [{ type: 4, custom_id: 'answer', style: 2, required: true, min_length: 1, max_length: 1800, label: 'Câu trả lời của anh' }],
      }],
    },
  };
}
