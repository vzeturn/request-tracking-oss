import { describe, expect, it } from 'vitest';
import type { Me } from '../web/src/api';
import { isAt, navItems, splitForPhone } from '../web/src/components/nav/items';

const me = (role: Me['user']['role'], billing: boolean): Me =>
  ({ user: { email: 'a@example.test', name: 'A', role }, org: null, orgs: [], billing }) as unknown as Me;
const paths = (items: { to: string }[]): string[] => items.map((item) => item.to);

describe('navigation items', () => {
  it('keeps the rail gating: owner sees everything, viewer cannot create, machines and admin are owner-only', () => {
    expect(paths(navItems(me('owner', true)))).toEqual(['/', '/new', '/chat', '/costs', '/metrics', '/customers', '/roadmap', '/machines', '/acceptance', '/library', '/app', '/privacy', '/admin']);
    expect(paths(navItems(me('partner', true)))).toEqual(['/', '/new', '/chat', '/costs', '/metrics', '/customers', '/library', '/app', '/privacy']);
    expect(paths(navItems(me('viewer', false)))).toEqual(['/', '/metrics', '/library', '/app', '/privacy']);
  });

  it('puts at most four tabs on the phone bar, create in the middle, and the rest in the sheet', () => {
    const owner = splitForPhone(navItems(me('owner', true)));
    expect(paths(owner.primary)).toEqual(['/', '/library', '/new', '/admin']);
    expect(paths(owner.more)).toEqual(['/chat', '/costs', '/metrics', '/customers', '/roadmap', '/machines', '/acceptance', '/app', '/privacy']);

    const partner = splitForPhone(navItems(me('partner', true)));
    expect(paths(partner.primary)).toEqual(['/', '/library', '/new', '/costs']);
    expect(paths(partner.more)).toEqual(['/chat', '/metrics', '/customers', '/app', '/privacy']);

    const partnerUnbilled = splitForPhone(navItems(me('partner', false)));
    expect(paths(partnerUnbilled.primary)).toEqual(['/', '/library', '/new', '/metrics']);
    expect(paths(partnerUnbilled.more)).toEqual(['/chat', '/customers', '/app', '/privacy']);

    const viewer = splitForPhone(navItems(me('viewer', false)));
    expect(paths(viewer.primary)).toEqual(['/', '/library', '/metrics']);
    expect(paths(viewer.more)).toEqual(['/app', '/privacy']);
  });

  it('matches nested routes but keeps the request list exact', () => {
    const [list, , , costs] = navItems(me('owner', true));
    expect(isAt(list, '/')).toBe(true);
    expect(isAt(list, '/r/3')).toBe(false);
    expect(isAt(costs, '/costs/2026-11')).toBe(true);
    expect(isAt(costs, '/costsx')).toBe(false);
  });
});
