import { useState } from 'react';
import { PRIORITY_LABELS, STATUSES, TYPE_LABELS, progressOf, type Status, type WaitingOn } from '@shared';
import { AiMark } from '../../components/AiMark';
import { Icon } from '../../components/Icon';
import type { AiSearch } from './useAiSearch';
import { Bi } from '../../i18n/Bi';
import { both, t, tVi } from '../../i18n';
import type { Key, Vars } from '../../i18n';

interface Named { id: string; name: string }

/** The label of a state token (`status` or `status:waiting_on`), the way the tiles name it. */
const stateLabel = (token: string, say: (key: Key) => string): string => {
  const [status = '', waiting = ''] = token.split(':');
  if (!(STATUSES as readonly string[]).includes(status)) return token;
  return say(`state.${progressOf(status as Status, waiting as WaitingOn | '').state}`);
};

/** A chip value that is itself a label (a type, a priority): English and Vietnamese from the dictionary. */
function named(prefix: 'type' | 'prio', value: string, known: Record<string, string>): { vars: Vars; viVars: Vars } {
  if (!(value in known)) return { vars: { v: value }, viVars: { v: value } };
  const key = `${prefix}.${value}` as Key;
  return { vars: { v: t(key) }, viVars: { v: tVi(key) } };
}

export interface Chip { key: string; label: Key; vars?: Vars; viVars?: Vars; remove: () => void }

/** The chips of a parsed sentence, one per field and per synonym; removing one narrows nothing but that field. */
export function chipsOf(ai: AiSearch, projects: readonly Named[], orgs: readonly Named[], change: (next: AiSearch) => void): Chip[] {
  const { filter, terms } = ai;
  const drop = (field: keyof typeof filter) => () => { const next = { ...filter }; delete next[field]; change({ ...ai, filter: next }); };
  const chips: Chip[] = [];
  if (filter.states?.length) chips.push({ key: 'states', label: 'chip.states', vars: { v: [...new Set(filter.states.map((s) => stateLabel(s, t)))].join(', ') }, viVars: { v: [...new Set(filter.states.map((s) => stateLabel(s, tVi)))].join(', ') }, remove: drop('states') });
  if (filter.project) chips.push({ key: 'project', label: 'chip.project', vars: { v: projects.find((p) => p.id === filter.project)?.name ?? filter.project }, remove: drop('project') });
  if (filter.org) chips.push({ key: 'org', label: 'chip.org', vars: { v: orgs.find((o) => o.id === filter.org)?.name ?? filter.org }, remove: drop('org') });
  if (filter.type) chips.push({ key: 'type', label: 'chip.type', ...named('type', filter.type, TYPE_LABELS), remove: drop('type') });
  if (filter.priority) chips.push({ key: 'priority', label: 'chip.priority', ...named('prio', filter.priority, PRIORITY_LABELS), remove: drop('priority') });
  if (filter.tenant) chips.push({ key: 'tenant', label: 'chip.tenant', remove: drop('tenant') });
  if (filter.updated_days) chips.push({ key: 'days', label: 'chip.days', vars: { v: filter.updated_days }, remove: drop('updated_days') });
  if (filter.q) chips.push({ key: 'q', label: 'chip.q', vars: { v: filter.q }, remove: drop('q') });
  for (const term of terms) chips.push({ key: `term:${term}`, label: 'chip.term', vars: { v: term }, remove: () => change({ ...ai, terms: terms.filter((t) => t !== term) }) });
  return chips;
}

/**
 * The sentence as chips with "Vì sao?" (how the AI read it), "Sửa" (hand the chips that the normal filters can hold to
 * those filters) and "Bỏ" (drop the AI filter and go back to plain title search). Each chip can also be removed alone.
 */
export function SearchChips({ ai, chips, onEdit, onDrop }: { ai: AiSearch; chips: Chip[]; onEdit: () => void; onDrop: () => void }) {
  const [why, setWhy] = useState(false);
  return (
    <div className="search-chips" data-testid="search-chips">
      <div className="search-chips-row">
        <span className="search-chips-lead small"><AiMark /> <Bi k="chip.lead" /></span>
        <ul className="search-chip-list" aria-label={both('chip.list')}>
          {chips.map((chip) => (
            <li key={chip.key} className="chip search-chip">
              <Bi k={chip.label} vars={chip.vars} viVars={chip.viVars} />
              <button type="button" className="search-chip-x" aria-label={`${both('btn.remove')} ${t(chip.label, chip.vars)}`} onClick={chip.remove}><Icon name="close" size={12} /></button>
            </li>
          ))}
          {chips.length === 0 && <li className="muted small"><Bi k="chip.none" /></li>}
        </ul>
        <span className="search-chips-actions">
          <button type="button" className="btn sm ghost" aria-expanded={why} onClick={() => setWhy(!why)}><Bi k="chip.why" /></button>
          <button type="button" className="btn sm ghost" onClick={onEdit}><Bi k="chip.edit" /></button>
          <button type="button" className="btn sm ghost" onClick={onDrop}><Bi k="chip.drop" /></button>
        </span>
      </div>
      {why && (
        <div className="search-chips-why small" data-testid="search-why">
          <p><b><Bi k="chip.typed" /></b> {ai.text}</p>
          <p><b><Bi k="chip.read" /></b> {ai.why || <Bi k="chip.noWhy" />}</p>
          <p className="muted">Mục có dấu ≈ là từ gần nghĩa AI thêm vào; yêu cầu khớp từ đó trong tiêu đề, mô tả hoặc bình luận gần đây cũng được tìm thấy, tiêu đề xếp trước. AI chỉ chọn trong dự án và giá trị bạn được xem.</p>
        </div>
      )}
    </div>
  );
}
