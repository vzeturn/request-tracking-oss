import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { OwnerAlert } from '../web/src/api';
import { NoticeStack } from '../web/src/components/alerts/OwnerToasts';
import { dropSettled, sortAlerts, splitNotices } from '../web/src/components/alerts/notices';

const alert = (id: number, tier: OwnerAlert['tier'] = 'owner', phase: OwnerAlert['phase'] = 'action'): OwnerAlert => (
  { id, request_id: id, playbook: 'owner_action', tier, phase, title: `Alert ${id}`, body: '', runbook: '', created_at: '2026-11-26T00:00:00Z' } as OwnerAlert);
const html = (alerts: OwnerAlert[], expanded: boolean): string => renderToStaticMarkup(
  createElement(StaticRouter, { location: '/' }, createElement(NoticeStack, { alerts, expanded, onToggle: () => undefined, onClose: () => undefined })));

describe('owner notices (RT-1311)', () => {
  const five = [1, 2, 3, 4, 5].map((id) => alert(id));

  it('shows at most three rows while collapsed and counts the rest', () => {
    expect(splitNotices(five, false)).toMatchObject({ hidden: 2 });
    expect(splitNotices(five, false).visible).toHaveLength(3);
    expect(splitNotices(five, true)).toMatchObject({ hidden: 0 });
    expect(splitNotices(five.slice(0, 3), false).hidden).toBe(0);
  });

  it('renders a focusable +N button, collapsed by default, and every row once expanded', () => {
    const collapsed = html(five, false);
    expect(collapsed.match(/owner-toast /g)).toHaveLength(3);
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain('+2');
    const open = html(five, true);
    expect(open.match(/owner-toast /g)).toHaveLength(5);
    expect(open).toContain('aria-expanded="true"');
    expect(html(five.slice(0, 2), false)).not.toContain('owner-toasts-more');
    expect(html([], false)).toBe('');
  });

  it('puts high risk first, then owner, then done notes', () => {
    expect(sortAlerts([alert(1, 'info', 'done'), alert(2, 'owner'), alert(3, 'high')]).map((a) => a.id)).toEqual([3, 2, 1]);
  });

  it('drops a sticky notice whose alert is no longer open, but keeps read-once done notes', () => {
    const kept = dropSettled([alert(1), alert(2), alert(3, 'info', 'done')], new Set([2]));
    expect(kept.map((a) => a.id)).toEqual([2, 3]);
  });
});
