import type { ReactNode } from 'react';
import { withAi } from '../components/AiMark';
import { fill } from './entry';
import { entry, type Key, type Vars } from './index';

/**
 * A bilingual label (RT-0996): English on screen; Vietnamese in the same spot on hover, keyboard focus of the control
 * it sits in, or a long press on touch (see reveal.ts), with the hint as the tooltip. Both texts share one grid cell,
 * so the box is as wide as the longer one and nothing around it moves when the language flips. Each layer carries its
 * own lang, and both stay in the accessible name ("Approve Duyệt"), so a screen reader gets the label in both languages,
 * each with the right voice, and anything that finds a control by its Vietnamese name still finds it.
 * `viVars` fills the Vietnamese when a value itself differs by language (a state name); `ai` draws "AI" as the mark.
 */
export function Bi({ k, vars, viVars, ai }: { k: Key; vars?: Vars; viVars?: Vars; ai?: boolean }) {
  const { en, vi, hint } = entry(k);
  const shownEn = fill(en, vars);
  const shownVi = fill(vi, viVars ?? vars);
  const show = (text: string): ReactNode => (ai ? withAi(text) : text);
  if (shownEn === shownVi && !hint) return <>{show(shownEn)}</>;
  return (
    <span className="bi" data-tip={hint ? fill(hint, viVars ?? vars) : undefined}>
      <span className="bi-en" lang="en">{show(shownEn)}</span>
      <span className="bi-vi" lang="vi">{show(shownVi)}</span>
    </span>
  );
}
