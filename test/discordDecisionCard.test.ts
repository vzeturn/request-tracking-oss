import { describe, expect, it } from 'vitest';
import { DECISION_ACCENT, decisionCustomId, decisionMessage, decisionModal, parseDecisionId, type DecisionPress } from '../src/discord/decisionCard';
import { accessAsk, validateAsk } from '../src/services/decisionAsk';

const ask = accessAsk({ requestId: 42, missing: ['quyền ghi repo LGC-PadOrder'], why: 'git push trả 403', projectId: 'pad-order', ownerTier: false });
const base = { id: 7, requestId: 42, ask, tier: 'owner' as const, tierReason: 'chạm "trả phí", việc chỉ chủ dự án quyết', answer: '', answeredBy: '', publicUrl: 'https://rt.test' };

type Component = { type: number; style?: number; label?: string; custom_id?: string; max_values?: number; components?: Component[] };
const flat = (components: unknown): Component[] =>
  (components as Component[]).flatMap((row) => row.components ?? []);

describe('decision card on Discord (RT-0864)', () => {
  it('renders the open card AskUserQuestion-style', () => {
    expect(decisionMessage({ ...base, status: 'open' })).toMatchSnapshot();
  });

  it('renders a multi-select ask as a string select with max_values > 1', () => {
    const multi = validateAsk({ ...ask, multiSelect: true });
    const message = decisionMessage({ ...base, ask: multi, status: 'open' });
    expect(message).toMatchSnapshot();
    const select = flat(message.components).find((c) => c.type === 3);
    expect(select).toMatchObject({ custom_id: 'dq:7:s', max_values: 3 });
  });

  it('styles the recommended option primary and labels it "(Đề xuất)", always offers "Khác…"', () => {
    const buttons = flat(decisionMessage({ ...base, status: 'open' }).components);
    expect(buttons[0]).toMatchObject({ style: 1, label: 'Cấp cho cả tổ chức (Đề xuất)', custom_id: 'dq:7:o:0' });
    expect(buttons.slice(1, 3).map((b) => b.style)).toEqual([2, 2]);
    expect(buttons.find((b) => b.label === 'Khác…')).toMatchObject({ custom_id: 'dq:7:x' });
    const [embed] = decisionMessage({ ...base, status: 'open' }).embeds as Array<Record<string, unknown>>;
    expect(embed).toMatchObject({ color: DECISION_ACCENT, title: '◆ Cần quyết định · Cấp quyền', footer: { text: 'RT-0042 · trả lời một chạm' } });
  });

  it('round-trips every custom_id the card carries, and rejects anything else', () => {
    const presses: DecisionPress[] = [
      { kind: 'option', askId: 7, index: 0 }, { kind: 'option', askId: 123456, index: 3 },
      { kind: 'select', askId: 7 }, { kind: 'other', askId: 7 }, { kind: 'modal', askId: 7 },
    ];
    for (const press of presses) expect(parseDecisionId(decisionCustomId(press))).toEqual(press);
    for (const component of flat(decisionMessage({ ...base, status: 'open' }).components)) {
      if (component.custom_id) expect(parseDecisionId(component.custom_id)).toMatchObject({ askId: 7 });
    }
    expect((decisionModal(7, 'Cấp quyền').data as { custom_id: string }).custom_id).toBe('dqm:7');
    for (const bad of ['rt:answer:7:0', 'dq:7:o', 'dq:7:s:1', 'dq:x:o:1', 'dqm:7:1', 'dq:7:z']) expect(parseDecisionId(bad)).toBeNull();
  });

  it('collapses to "✓ Đã chọn" with no buttons once the owner answers', () => {
    const message = decisionMessage({ ...base, status: 'answered', answer: 'Cấp cho cả tổ chức', answeredBy: 'Chủ dự án' });
    expect(message).toMatchSnapshot();
    expect(message.components).toEqual([]);
  });

  it('shows the hub\'s own choice and its reason', () => {
    const message = decisionMessage({ ...base, tier: 'hub', tierReason: 'trong quyền tự quyết của AI hub, rủi ro vừa', status: 'answered', answer: 'Cấp cho cả tổ chức', answeredBy: 'AI hub' });
    const [embed] = message.embeds as Array<{ title: string; description: string }>;
    expect(embed.title).toBe('✦ AI hub đã tự quyết · Cấp quyền');
    expect(embed.description).toContain('AI hub tự chọn: **Cấp cho cả tổ chức** vì trong quyền tự quyết của AI hub, rủi ro vừa.');
    expect(message.components).toEqual([]);
  });
});
