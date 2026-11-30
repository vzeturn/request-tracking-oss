import type { OwnerAlert } from '../../api';

/** Pure rules of the owner notice list (RT-1311), kept apart from the component so they are unit-tested directly. */
export const MAX_VISIBLE = 3;
export const EXPANDED_KEY = 'rt.notices.expanded';

/** High risk on top, then what waits on the owner, then done notes; newest first inside a tier. */
export const TIER_RANK = { high: 0, owner: 1, info: 2 } as const;

export const sortAlerts = (list: OwnerAlert[]): OwnerAlert[] => [...list].sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || b.id - a.id);

/** What to draw: at most MAX_VISIBLE rows while collapsed, every row once expanded; `hidden` is the "+N" count. */
export function splitNotices(list: OwnerAlert[], expanded: boolean): { visible: OwnerAlert[]; hidden: number } {
  if (expanded || list.length <= MAX_VISIBLE) return { visible: list, hidden: 0 };
  return { visible: list.slice(0, MAX_VISIBLE), hidden: list.length - MAX_VISIBLE };
}

/** A toast that asks for action or tells of a running fix stays only while its alert is open; done notes are read-once. */
export const dropSettled = (list: OwnerAlert[], open: ReadonlySet<number>): OwnerAlert[] => list.filter((alert) => alert.phase === 'done' || open.has(alert.id));

export function readExpanded(): boolean {
  try { return window.localStorage.getItem(EXPANDED_KEY) === '1'; } catch { return false; }
}
export function saveExpanded(value: boolean): void {
  try { window.localStorage.setItem(EXPANDED_KEY, value ? '1' : '0'); } catch { /* private mode: the choice just is not remembered */ }
}
