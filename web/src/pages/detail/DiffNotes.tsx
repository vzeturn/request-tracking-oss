import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import type { RequestDetail } from '@shared';
import { call } from '../../api';
import { errorText, useToast } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { both, t, tVi } from '../../i18n';
import type { Tab } from './DetailTabs';
import './diffNotes.css';

/**
 * Line notes on a delivered diff (RT-1535, Orca F1): a plain diff table with a "+" on each changed line, the notes
 * under their line and in one list, and "Send notes", which reopens the request with one rework brief.
 * Mirrors DiffNotesView of src/services/diffNotes.ts (web/ reads src/ only through @shared).
 */
export type DiffLineKind = 'hunk' | 'ctx' | 'add' | 'del';
export interface DiffLine { kind: DiffLineKind; old: number | null; new: number | null; text: string }
export interface DiffFile { path: string; lines: DiffLine[] }
export type NoteSide = 'old' | 'new';
export type NoteState = 'open' | 'sent' | 'outdated' | 'resolved';
export interface DiffNote {
  id: number; delivery_id: number; file: string; line: number; side: NoteSide; body: string; author: string;
  created_at: string; state: NoteState;
}
export interface DiffNotesData {
  enabled: boolean; delivery_id: number | null; files: DiffFile[]; notes: DiffNote[]; can_note: boolean; can_send: boolean;
}
export interface NoteDraft { file: string; line: number; side: NoteSide; body: string }

const MAX_NOTE = 2000;

export const diffNotesApi = {
  get: (id: number) => call<DiffNotesData>('GET', `/requests/${id}/diff-notes`),
  add: (id: number, deliveryId: number, draft: NoteDraft) =>
    call<DiffNote>('POST', `/requests/${id}/diff-notes`, { delivery_id: deliveryId, ...draft }),
  resolve: (id: number, noteId: number) => call<DiffNotesData>('POST', `/requests/${id}/diff-notes/${noteId}/resolve`),
  send: (id: number) => call<RequestDetail>('POST', `/requests/${id}/diff-notes/send`),
};

const queryKey = (id: number) => ['diff-notes', id] as const;

/** The notes of a request; `enabled: false` while the flag orca_f1_enabled is off, and then no tab is shown. */
export function useDiffNotes(id: number) {
  return useQuery({ queryKey: queryKey(id), queryFn: () => diffNotesApi.get(id), enabled: Number.isInteger(id) && id > 0 });
}

/** The side and number a note on this line is written against: added and context lines by their new number. */
function anchor(line: DiffLine): { side: NoteSide; line: number } | null {
  if (line.kind === 'del' && line.old !== null) return { side: 'old', line: line.old };
  if ((line.kind === 'add' || line.kind === 'ctx') && line.new !== null) return { side: 'new', line: line.new };
  return null;
}

const keyOf = (file: string, side: NoteSide, line: number): string => `${file}:${side}:${line}`;
const SIGN: Record<DiffLineKind, string> = { add: '+', del: '-', ctx: ' ', hunk: '' };

export interface DiffNotesBodyProps {
  data: DiffNotesData;
  busy?: boolean;
  onAdd: (draft: NoteDraft) => void;
  onResolve: (noteId: number) => void;
  onSend: () => void;
}

/** The panel itself, without data loading: what the tests render. */
export function DiffNotesBody({ data, busy = false, onAdd, onResolve, onSend }: DiffNotesBodyProps) {
  const [open, setOpen] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const byLine = new Map<string, DiffNote[]>();
  for (const note of data.notes) {
    if (note.delivery_id !== data.delivery_id) continue;
    const key = keyOf(note.file, note.side, note.line);
    byLine.set(key, [...(byLine.get(key) ?? []), note]);
  }
  const live = data.notes.filter((n) => n.state === 'open' || n.state === 'outdated');
  const save = (file: string, side: NoteSide, line: number) => {
    const body = draft.trim();
    if (!body) return;
    onAdd({ file, side, line, body });
    setDraft(''); setOpen(null);
  };

  return (
    <section className="card diff-notes" aria-labelledby="diff-notes-title">
      <div className="card-head">
        <h2 id="diff-notes-title"><Bi k="dn.title" /></h2>
        {data.can_send && (
          <button type="button" className="btn primary sm" disabled={busy || live.length === 0} onClick={onSend}>
            <Bi k="dn.send" vars={{ n: live.length }} />
          </button>
        )}
      </div>
      <div className="card-body">
        {data.files.length === 0 && <p className="hint"><Bi k="dn.noDiff" /></p>}
        {data.files.map((file) => (
          <div key={file.path} className="dn-file">
            <h3 className="dn-path">{file.path}</h3>
            <table className="dn-table">
              <tbody>
                {file.lines.map((line, i) => {
                  if (line.kind === 'hunk') return <tr key={i} className="dn-hunk"><td colSpan={4}>{line.text}</td></tr>;
                  const at = anchor(line);
                  const key = at ? keyOf(file.path, at.side, at.line) : '';
                  const notes = byLine.get(key) ?? [];
                  const changed = line.kind !== 'ctx';
                  return (
                    <Fragment key={i}>
                      <tr className={`dn-line dn-${line.kind}`}>
                        <td className="dn-no num">{line.old ?? ''}</td>
                        <td className="dn-no num">{line.new ?? ''}</td>
                        <td className="dn-gutter">
                          {data.can_note && changed && at && (
                            <button type="button" className="dn-plus" aria-label={both('dn.addNote')} title={t('dn.addNote')}
                              aria-expanded={open === key} onClick={() => { setOpen(open === key ? null : key); setDraft(''); }}>+</button>
                          )}
                        </td>
                        <td className="dn-code"><span aria-hidden="true">{SIGN[line.kind]}</span>{line.text}</td>
                      </tr>
                      {(notes.length > 0 || open === key) && at && (
                        <tr className="dn-notes-row">
                          <td colSpan={3} />
                          <td>
                            {notes.map((note) => <p key={note.id} className={`dn-note dn-${note.state}`}><b>{note.author}</b>: {note.body}</p>)}
                            {open === key && (
                              <form className="dn-form" onSubmit={(e) => { e.preventDefault(); save(file.path, at.side, at.line); }}>
                                <textarea className="input" rows={2} maxLength={MAX_NOTE} value={draft} autoFocus aria-label={both('dn.addNote')}
                                  placeholder={t('dn.notePh')} data-tip={tVi('dn.notePh')} onChange={(e) => setDraft(e.target.value)} />
                                <p className="row mt-2">
                                  <button type="submit" className="btn primary sm" disabled={busy || !draft.trim()}><Bi k="dn.save" /></button>
                                  <button type="button" className="btn ghost sm" onClick={() => setOpen(null)}><Bi k="btn.cancel" /></button>
                                </p>
                              </form>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}
        <h3 className="mt-2"><Bi k="dn.list" vars={{ n: data.notes.length }} /></h3>
        {data.notes.length === 0 ? <p className="hint"><Bi k="dn.noNotes" /></p> : (
          <ul className="dn-list">
            {data.notes.map((note) => (
              <li key={note.id} className={`dn-item dn-${note.state}`}>
                <span className="dn-ref num">{note.file}:{note.line}</span>
                <span className={`pill dn-pill dn-${note.state}`}><Bi k={`dn.state.${note.state}`} /></span>
                <span className="dn-body">{note.body}</span>
                {(data.can_note || data.can_send) && note.state !== 'resolved' && (
                  <button type="button" className="btn ghost sm" disabled={busy} onClick={() => onResolve(note.id)}><Bi k="dn.resolve" /></button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

/** Loads nothing itself: RequestDetail holds the query (to decide on the tab) and hands its data down. */
export function DiffNotesPanel({ request, data, onChange }: { request: RequestDetail; data: DiffNotesData; onChange: (next: RequestDetail) => void }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try { await work(); } catch (error) { toast(errorText(error), true); } finally {
      setBusy(false);
      void queryClient.invalidateQueries({ queryKey: queryKey(request.id) });
    }
  };
  return (
    <DiffNotesBody
      data={data} busy={busy}
      onAdd={(draft) => { if (data.delivery_id !== null) void run(() => diffNotesApi.add(request.id, data.delivery_id!, draft)); }}
      onResolve={(noteId) => void run(() => diffNotesApi.resolve(request.id, noteId))}
      onSend={() => void run(async () => { onChange(await diffNotesApi.send(request.id)); toast(t('dn.sent')); })}
    />
  );
}

/** The tab, only while the flag is on and the delivery has a diff or notes. */
export function diffNotesTab(request: RequestDetail, data: DiffNotesData | undefined, onChange: (next: RequestDetail) => void): Tab[] {
  if (!data?.enabled || (data.files.length === 0 && data.notes.length === 0)) return [];
  const live = data.notes.filter((n) => n.state === 'open' || n.state === 'outdated').length;
  return [{ id: 'notes', label: 'tab.diffNotes', icon: 'list', count: String(live), panel: <DiffNotesPanel request={request} data={data} onChange={onChange} /> }];
}
