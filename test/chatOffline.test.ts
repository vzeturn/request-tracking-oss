import { describe, expect, it } from 'vitest';
import type { ChatAssistant } from '../src/ai/chat';
import { OFFLINE_MODEL, offlineTurn } from '../src/ai/chatOffline';
import { chatConfirm, chatTurn } from '../src/services/chatIntake';
import { EMPTY_DRAFT } from './chatModel';
import { PARTNER, ctxOf, testEnv } from './d1';

/** RT-1690: the chat is the only way to file a request, so it keeps working while the model is away. */

const ONE = [{ id: 'pad-order', name: 'Acme PDA Order' }];
const TWO = [...ONE, { id: 'checkin', name: 'Check-In Online' }];
const user = (text: string) => ({ role: 'user' as const, text });
const LONG = 'Máy in ở quầy spa không ra bill từ sáng nay, cả ba quầy thu ngân đều bị';

describe('offlineTurn', () => {
  it('writes the person\'s own words into one ready draft when the project is known', () => {
    const { turn, model, costUsd } = offlineTurn(ONE, [user(LONG)], []);
    expect(model).toBe(OFFLINE_MODEL);
    expect(costUsd).toBe(0);
    expect(turn.intent).toBe('create_request');
    expect(turn.drafts).toHaveLength(1);
    expect(turn.drafts[0]).toMatchObject({ project_id: 'pad-order', title: LONG, description: LONG, ready: true, key: '' });
    expect(turn.reply).toContain('tạm ngưng');
  });

  it('asks which project and takes a number or a name as the answer, without adding it to the description', () => {
    const first = offlineTurn(TWO, [user('Thêm báo cáo doanh thu theo ca cho quản lý, xuất được Excel')], []);
    expect(first.turn.intent).toBe('clarify');
    expect(first.turn.drafts[0]).toMatchObject({ project_id: '', ready: false });
    expect(first.turn.reply).toContain('1. Acme PDA Order');
    expect(first.turn.reply).toContain('2. Check-In Online');
    const open = [{ key: 'd1', draft: { ...EMPTY_DRAFT, ...first.turn.drafts[0]! }, ready: false }];
    const messages = [user('Thêm báo cáo doanh thu theo ca cho quản lý, xuất được Excel'), { role: 'assistant' as const, text: first.turn.reply }];
    for (const answer of ['2', 'check-in online', 'CHECKIN']) {
      const next = offlineTurn(TWO, [...messages, user(answer)], open);
      expect(next.turn.drafts).toHaveLength(1);
      expect(next.turn.drafts[0]).toMatchObject({ key: 'd1', project_id: 'checkin', ready: true, description: 'Thêm báo cáo doanh thu theo ca cho quản lý, xuất được Excel' });
    }
  });

  it('picks the one project the text names, and asks for more when the text is too short', () => {
    expect(offlineTurn(TWO, [user('Trang Check-In Online cần thêm nút in lại phiếu cho lễ tân')], []).turn.drafts[0]).toMatchObject({ project_id: 'checkin', ready: true });
    const short = offlineTurn(ONE, [user('máy in hỏng')], []);
    expect(short.turn.drafts[0]).toMatchObject({ ready: false });
    expect(short.turn.reply).toContain('mô tả thêm');
  });

  it('cuts a long first line at a word, within the title limit', () => {
    const long = `${'Mình cần hai việc riêng cho dự án PDA Order: in phiếu bếp riêng cho từng món, bếp cần tách phiếu để chia trạm nấu; '}thêm báo cáo doanh thu theo ca`;
    const { turn } = offlineTurn(ONE, [user(long)], []);
    const title = turn.drafts[0]!.title;
    expect(title.length).toBeLessThanOrEqual(120);
    expect(title.endsWith('…')).toBe(true);
    expect(long.startsWith(title.slice(0, -1))).toBe(true);
    expect(long[title.length - 1]).toMatch(/[\s,;:]/);
    expect(turn.drafts[0]!.description).toBe(long);
  });

  it('leaves drafts the model wrote untouched', () => {
    const open = [
      { key: 'd1', draft: { ...EMPTY_DRAFT, project_id: 'pad-order', type: 'feature' as const, title: 'In phiếu bếp riêng cho từng món', description: 'Bếp cần tách phiếu để chia trạm nấu.' }, ready: true },
      { key: 'd2', draft: { ...EMPTY_DRAFT, project_id: 'pad-order', type: 'report' as const, title: 'Báo cáo doanh thu theo ca', description: 'Quản lý cần xem doanh thu theo ca.' }, ready: false },
    ];
    const { turn } = offlineTurn(ONE, [user('Mình cần hai việc'), user('thêm ý nữa cho báo cáo')], open);
    expect(turn.intent).toBe('clarify');
    expect(turn.drafts.map((d) => [d.key, d.title, d.ready])).toEqual([['d1', open[0]!.draft.title, true], ['d2', open[1]!.draft.title, false]]);
    expect(turn.reply).toContain('vẫn tạo được');
  });
});

describe('chat turn while the model is away', () => {
  it('still ends in a filed request when every key fails', async () => {
    const env = testEnv();
    const ctx = ctxOf(env, PARTNER);
    const down: ChatAssistant = async () => { throw Object.assign(new Error('403 Request not allowed'), { status: 403 }); };
    let turn = await chatTurn(ctx, { text: LONG }, down);
    expect(turn.reply).toContain('tạm ngưng');
    expect(turn.drafts).toHaveLength(1);
    if (!turn.ready) {
      // The partner of the test stack sees several projects: answer the question with the first one.
      expect(turn.reply).toContain('1. ');
      turn = await chatTurn(ctx, { session_id: turn.session_id, text: '1' }, down);
    }
    expect(turn.ready).toBe(true);
    expect(turn.drafts).toHaveLength(1);
    expect(turn.drafts[0]!.draft).toMatchObject({ title: LONG, description: LONG });
    const made = await chatConfirm(ctx, { session_id: turn.session_id, action: 'create_request' });
    expect(made.request).toMatchObject({ title: LONG, status: 'submitted' });
  });
});
