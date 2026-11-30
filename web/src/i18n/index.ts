import type { Action, Status } from '@shared';
import { fill, type Entry, type Vars } from './entry';
import { admin } from './dict/admin';
import { account } from './dict/account';
import { accept } from './dict/accept';
import { chat } from './dict/chat';
import { common } from './dict/common';
import { detail } from './dict/detail';
import { enums } from './dict/enums';
import { evidence } from './dict/evidence';
import { form } from './dict/form';
import { library } from './dict/library';
import { list } from './dict/list';
import { metrics } from './dict/metrics';
import { pages } from './dict/pages';
import { timeline } from './dict/timeline';
import { diffNotes } from './dict/diffNotes';
import { costs } from './dict/costs';

/**
 * The one dictionary of UI chrome (RT-0996): key -> { en, vi, hint? }, split by area to keep each file small.
 * What people type (titles, descriptions, comments, project names) is never in here and never translated.
 */
export const DICT = { ...common, ...enums, ...list, ...detail, ...timeline, ...form, ...library, ...admin, ...metrics, ...pages, ...chat, ...account, ...evidence, ...accept, ...diffNotes, ...costs };
export type Key = keyof typeof DICT;
export type { Entry, Vars };

/** True when a label is a dictionary key rather than text typed by a user (a person's or console's name). */
export const isKey = (label: string): label is Key => Object.hasOwn(DICT, label);
export const entry = (key: Key): Entry => DICT[key] as Entry;
/** The English text: for attributes (aria-label, placeholder) and anything that cannot hold a <Bi>. */
export const t = (key: Key, vars?: Vars): string => fill(entry(key).en, vars);
export const tVi = (key: Key, vars?: Vars): string => fill(entry(key).vi, vars);
/**
 * Tooltip text for something with no visible label (an icon, a ring): the English name, the Vietnamese one, and the
 * hint when there is one, so a hover still gives both languages.
 */
export function tip(key: Key, vars?: Vars): string {
  const { en, vi, hint } = entry(key);
  const pair = en === vi ? fill(en, vars) : `${fill(en, vars)} · ${fill(vi, vars)}`;
  return hint ? `${pair}: ${fill(hint, vars)}` : pair;
}
/**
 * An accessible name in both languages ("Project Dự án"), the same name a <Bi> label gives its control, for a control
 * whose name lives in an attribute (a select, a search box, an icon button).
 */
export function both(key: Key, vars?: Vars): string {
  const en = t(key, vars);
  const vi = tVi(key, vars);
  return en === vi ? en : `${en} ${vi}`;
}

/** The label key of an action button: "reopen" reads differently on a closed or a rejected request (actionLabel). */
export function actionKey(action: Action, status: Status): Key {
  if (action === 'reopen' && status === 'rejected') return 'action.reopenRejected';
  return action === 'reopen' && status !== 'delivered' ? 'action.reopenClosed' : `action.${action}`;
}
