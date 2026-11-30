import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DiffNotesBody, type DiffNotesData } from '../web/src/pages/detail/DiffNotes';

const base: DiffNotesData = {
  enabled: true, delivery_id: 7, can_note: true, can_send: true,
  files: [{ path: 'src/app.ts', lines: [
    { kind: 'hunk', old: null, new: null, text: '@@ -1,2 +1,2 @@' },
    { kind: 'ctx', old: 1, new: 1, text: 'const a = 1;' },
    { kind: 'del', old: 2, new: null, text: 'const b = 2;' },
    { kind: 'add', old: null, new: 2, text: 'const b = 3;' },
  ] }],
  notes: [
    { id: 1, delivery_id: 7, file: 'src/app.ts', line: 2, side: 'new', body: 'Use a constant', author: 'Partner', created_at: '2026-11-28T00:00:00Z', state: 'open' },
    { id: 2, delivery_id: 5, file: 'src/old.ts', line: 9, side: 'new', body: 'Gone line', author: 'Partner', created_at: '2026-11-27T00:00:00Z', state: 'outdated' },
  ],
};
const html = (data: DiffNotesData): string => renderToStaticMarkup(
  createElement(DiffNotesBody, { data, onAdd: () => undefined, onResolve: () => undefined, onSend: () => undefined }));

describe('diff notes panel (RT-1535)', () => {
  it('puts a + only on changed lines and shows a note under its line', () => {
    const out = html(base);
    expect(out.match(/class="dn-plus"/g)).toHaveLength(2);
    expect(out).toContain('Use a constant');
    expect(out).toContain('<table class="dn-table">');
  });

  it('lists every note with its state, outdated ones kept', () => {
    const out = html(base);
    expect(out).toContain('src/old.ts:9');
    expect(out).toContain('dn-pill dn-outdated');
    expect(out).toContain('Send notes (2)');
  });

  it('hides + and Send for someone who may not note or send', () => {
    const out = html({ ...base, can_note: false, can_send: false });
    expect(out).not.toContain('dn-plus');
    expect(out).not.toContain('Send notes');
  });
});
