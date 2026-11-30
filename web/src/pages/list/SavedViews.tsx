import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../api';
import { errorText, useToast } from '../../components/ui';
import { queryToView, viewToQuery, type ListView } from './viewQuery';
import { Bi } from '../../i18n/Bi';
import { both, t } from '../../i18n';

/** Saved views of the list: pick one to reopen it, or name the current filters to keep them (stored per person on the server). */
export function SavedViews({ current, onOpen }: { current: ListView; onOpen: (view: ListView) => void }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const views = useQuery({ queryKey: ['saved-views'], queryFn: api.views });
  const [chosen, setChosen] = useState('');
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['saved-views'] });
  const save = useMutation({
    mutationFn: () => api.saveView(name.trim(), viewToQuery(current)),
    onSuccess: (saved) => { setSaving(false); setName(''); setChosen(String(saved.id)); void refresh(); toast('Đã lưu chế độ xem'); },
    onError: (e) => toast(errorText(e), true),
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteView(id),
    onSuccess: () => { setChosen(''); void refresh(); toast('Đã xóa chế độ xem'); },
    onError: (e) => toast(errorText(e), true),
  });
  const list = views.data ?? [];
  // The picker names a view only while the filters still are that view.
  const picked = list.some((v) => String(v.id) === chosen && viewToQuery(queryToView(v.query)) === viewToQuery(current)) ? chosen : '';
  const open = (id: string) => {
    setChosen(id);
    const view = list.find((v) => String(v.id) === id);
    if (view) onOpen(queryToView(view.query));
  };

  return (
    <div className="saved-views">
      <select className="select" value={picked} onChange={(e) => open(e.target.value)} aria-label={both('views.label')}>
        <option value="">{t('views.label')}{list.length ? ` (${list.length})` : ''}</option>
        {list.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
      </select>
      {picked && <button type="button" className="btn" onClick={() => remove.mutate(Number(picked))} disabled={remove.isPending}><Bi k="btn.delete" /></button>}
      {saving ? (
        <form className="saved-views-form" onSubmit={(e) => { e.preventDefault(); if (name.trim()) save.mutate(); }}>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={t('views.name')} aria-label={both('views.name')} autoFocus />
          <button type="submit" className="btn primary" disabled={!name.trim() || save.isPending}><Bi k="btn.save" /></button>
          <button type="button" className="btn" onClick={() => setSaving(false)}><Bi k="btn.cancel" /></button>
        </form>
      ) : <button type="button" className="btn" onClick={() => setSaving(true)}><Bi k="views.save" /></button>}
    </div>
  );
}
