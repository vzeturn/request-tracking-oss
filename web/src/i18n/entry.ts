/**
 * One UI label in both languages (RT-0996). English is what the screen shows; Vietnamese appears in place on hover,
 * keyboard focus or a long press, and the hint (Vietnamese, optional) shows as the tooltip at the same moment.
 * Placeholders in `{name}` form are filled from the vars passed at the call site, in both languages.
 */
export interface Entry { en: string; vi: string; hint?: string }
export type Vars = Record<string, string | number>;
export type Dict = Record<string, Entry>;

export function fill(text: string, vars?: Vars): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}

/**
 * Builds the entries of an enum from two maps that share its keys, so the Vietnamese stays the one the Worker already
 * uses (src/shared.ts, src/progress.ts) and only the English lives here: `section('prio', EN, PRIORITY_LABELS)` gives
 * `prio.low`, `prio.high`, ... with their literal types kept for the `Key` union.
 */
export function section<P extends string, K extends string>(
  prefix: P, en: Record<K, string>, vi: Record<K, string>, hints?: Partial<Record<K, string>>,
): Record<`${P}.${K}`, Entry> {
  const out = {} as Record<`${P}.${K}`, Entry>;
  for (const key of Object.keys(en) as K[]) {
    const hint = hints?.[key];
    out[`${prefix}.${key}`] = hint ? { en: en[key], vi: vi[key], hint } : { en: en[key], vi: vi[key] };
  }
  return out;
}
