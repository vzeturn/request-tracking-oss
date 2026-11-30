import { useEffect, useState } from 'react';
import {
  PRIORITIES, PRIORITY_LABELS, RULES, TERMINAL_STATUSES, WORK_KINDS, WORK_KIND_LABELS, actionLabel, type Action, type Priority, type RequestDetail, type WorkKind,
} from '@shared';
import { ApiError, api } from '../../api';
import { useMe } from '../../App';
import { AiMark } from '../../components/AiMark';
import { Icon, type IconName } from '../../components/Icon';
import { approvedView, withPriority } from '../../undo';
import { useUndo } from '../../useUndo';
import { DeliverDialog } from './DeliverDialog';
import { AcceptDialog } from './AcceptDialog';
import { AssistPanel } from './AssistPanel';
import { ForecastRow } from './ForecastRow';
import { Dialog, Field, day, errorText, hours, useToast, vnd } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { actionKey, both, t, type Key } from '../../i18n';

const TONE: Partial<Record<Action, string>> = {
  approve: 'primary', start: 'primary', deliver: 'primary', accept: 'primary', reject: 'danger', cancel: 'danger',
};
const NOTE_LABEL: Partial<Record<Action, Key>> = {
  approve: 'sp.noteApprove', reject: 'sp.noteReject', request_info: 'sp.noteInfo', start: 'sp.note',
  deliver: 'sp.noteDeliver', accept: 'sp.noteAccept', reopen: 'sp.noteReopen', cancel: 'sp.noteCancel',
};
const numberOrNull = (text: string): number | null => (text.trim() === '' ? null : Number(text));

interface Props { request: RequestDetail; onChange: (next: RequestDetail) => void; refetch: () => void }

function ActionDialog({ request, action, onChange, close }: Props & { action: Action; close: () => void }) {
  const toast = useToast();
  const me = useMe();
  const undoable = useUndo();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [fields, setFields] = useState<Record<string, string>>({});
  const noteRequired = RULES[action].noteRequired;
  const label = actionLabel(action, request.status);
  const supplementing = action === 'reopen' && TERMINAL_STATUSES.includes(request.status);
  const ready = !noteRequired || note.trim().length >= 5;
  const submit = async () => {
    if (action === 'approve') {
      // Shown as approved at once; the server hears of it after 5 seconds unless "Hoàn tác" is pressed.
      close();
      const at = new Date().toISOString();
      void undoable({
        requestId: request.id, text: `Đã duyệt ${request.code}`,
        optimistic: (current) => approvedView(current, me.user.role, me.user.name, at, note),
        commit: (keepalive) => api.act(request.id, { action, note }, keepalive),
      });
      return;
    }
    setBusy(true);
    try {
      onChange(await api.act(request.id, { action, note }));
      toast(`${label}: đã ghi nhận.`);
      close();
    } catch (error) {
      setFields(error instanceof ApiError ? error.fields ?? {} : {});
      toast(errorText(error), true);
    } finally { setBusy(false); }
  };
  return (
    <Dialog title={<><Bi k={actionKey(action, request.status)} /> · {request.code}</>} onClose={close} footer={(
      <>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
        <button type="button" className={`btn ${TONE[action] ?? 'primary'}`} disabled={busy || !ready} onClick={() => void submit()}>{label}</button>
      </>
    )}>
      <Field label={<Bi k={supplementing ? 'sp.supplement' : NOTE_LABEL[action] ?? 'sp.note'} />} required={noteRequired} optional={!noteRequired} error={fields.note} hint={<Bi k="sp.inTimeline" />}>
        <textarea className="textarea" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </Dialog>
  );
}

function EstimateDialog({ request, onChange, close }: Props & { close: () => void }) {
  const toast = useToast();
  const [estimateHours, setEstimateHours] = useState(request.estimate_hours?.toString() ?? '');
  const [estimateCost, setEstimateCost] = useState(request.estimate_cost_vnd?.toString() ?? '');
  const [planned, setPlanned] = useState(request.planned_date ?? '');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      onChange(await api.delivery(request.id, {
        estimate_hours: numberOrNull(estimateHours), estimate_cost_vnd: numberOrNull(estimateCost), planned_date: planned || null,
      }));
      close();
    } catch (error) { toast(errorText(error), true); } finally { setBusy(false); }
  };
  return (
    <Dialog title={<Bi k="sp.estimateTitle" />} onClose={close} footer={(
      <>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void submit()}><Bi k="btn.save" /></button>
      </>
    )}>
      <div className="grid-2">
        <Field label={<Bi k="sp.estHours" />} optional><input className="input num" type="number" min="0" step="0.25" value={estimateHours} onChange={(e) => setEstimateHours(e.target.value)} /></Field>
        <Field label={<Bi k="sp.estCost" />} optional><input className="input num" type="number" min="0" step="1000" value={estimateCost} onChange={(e) => setEstimateCost(e.target.value)} /></Field>
      </div>
      <Field label={<Bi k="sp.planned" />} optional><input className="input" type="date" value={planned} onChange={(e) => setPlanned(e.target.value)} /></Field>
    </Dialog>
  );
}

function WorkDialog({ request, refetch, close }: Props & { close: () => void }) {
  const toast = useToast();
  const [kind, setKind] = useState<WorkKind>('labor');
  const [description, setDescription] = useState('');
  const [workHours, setWorkHours] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const ready = description.trim().length >= 3 && (kind === 'labor' ? workHours.trim() !== '' || amount.trim() !== '' : amount.trim() !== '');
  const submit = async () => {
    setBusy(true);
    try {
      await api.logWork(request.id, {
        kind, description, hours: numberOrNull(workHours), ...(amount.trim() === '' ? {} : { amount_vnd: Number(amount) }),
      });
      toast('Đã ghi nhận công và chi phí.');
      refetch();
      close();
    } catch (error) { toast(errorText(error), true); } finally { setBusy(false); }
  };
  return (
    <Dialog title={<Bi k="sp.workTitle" vars={{ code: request.code }} />} onClose={close} footer={(
      <>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
        <button type="button" className="btn primary" disabled={busy || !ready} onClick={() => void submit()}><Bi k="sp.log" /></button>
      </>
    )}>
      <Field label={<Bi k="sp.kind" />} required>
        <select className="select" value={kind} onChange={(e) => setKind(e.target.value as WorkKind)}>
          {WORK_KINDS.map((k) => <option key={k} value={k}>{t(`work.${k}`)}</option>)}
        </select>
      </Field>
      <Field label={<Bi k="sp.desc" />} required hint={<Bi k="sp.descHint" />}><input className="input" value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
      <div className="grid-2">
        <Field label={<Bi k="sp.hours" />} required={kind === 'labor' && amount.trim() === ''} optional={kind !== 'labor'}><input className="input num" type="number" min="0" step="0.25" value={workHours} onChange={(e) => setWorkHours(e.target.value)} /></Field>
        <Field label={<Bi k="sp.amount" />} required={kind !== 'labor'} hint={kind === 'labor' ? <Bi k="sp.amountHint" /> : undefined}><input className="input num" type="number" min="0" step="1000" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
      </div>
    </Dialog>
  );
}

/** Replying to a request for information happens in the conversation, where files can be attached. */
const visibleActions = (request: RequestDetail): Action[] => request.actions.filter((a) => a !== 'resubmit');

const ACTION_ICON: Record<Action, IconName> = {
  approve: 'approved', start: 'working', resubmit: 'chat', request_info: 'question', reopen: 'working',
  deliver: 'box', accept: 'seal', reject: 'rejected', cancel: 'slash',
};

/** One prominent action per screen (RT-0863): only the first primary-toned action keeps the accent; the rest are plain. */
function toneOf(a: Action, actions: Action[]): string {
  const tone = TONE[a] ?? '';
  return tone === 'primary' && actions.find((x) => TONE[x] === 'primary') !== a ? '' : tone;
}

/** The labelled buttons the bottom bar shows directly; everything else goes under "Thao tác khác". */
function splitActions(actions: Action[]): { main: Action[]; more: Action[] } {
  if (actions.length <= 2) return { main: actions, more: [] };
  const primary = actions.filter((a) => TONE[a] === 'primary').slice(0, 2);
  const main = primary.length > 0 ? primary : actions.slice(0, 1);
  return { main, more: actions.filter((a) => !main.includes(a)) };
}

/**
 * On narrow layouts the side panel falls below the whole page, so the actions sit in a bar pinned to the bottom of
 * the screen: the main move (Duyệt, Bắt đầu, Bàn giao, Nghiệm thu) is a labelled button the thumb reaches at any
 * scroll position, and the rest open from "Thao tác khác", which says how many there are.
 */
export function ActionDock(props: Props) {
  const { request } = props;
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  const actions = visibleActions(request);
  if (actions.length === 0) return null;
  const { main, more } = splitActions(actions);
  const choose = (a: Action) => { setOpen(false); setAction(a); };
  return (
    <>
      <div className="action-bar" role="toolbar" aria-label={both('sp.actionsBar')}>
        {more.length > 0 && (
          <div className={`action-more${open ? ' open' : ''}`}>
            {open && <button type="button" className="action-more-scrim" aria-label={both('sp.closeMore')} tabIndex={-1} onClick={() => setOpen(false)} />}
            {open && (
              <div className="action-more-menu" role="menu" aria-label={both('sp.more')}>
                {more.map((a) => (
                  <button key={a} type="button" role="menuitem" className={`action-more-item t-${TONE[a] ?? 'neutral'}`} onClick={() => choose(a)}>
                    <Icon name={ACTION_ICON[a]} size={16} />
                    <span><Bi k={actionKey(a, request.status)} /></span>
                  </button>
                ))}
              </div>
            )}
            <button type="button" className="btn action-more-toggle" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(!open)}>
              <Bi k="sp.more" /> <b className="action-more-count num">{more.length}</b>
            </button>
          </div>
        )}
        {main.map((a) => (
          <button key={a} type="button" className={`btn action-main ${toneOf(a, main)}`} onClick={() => choose(a)}>
            <Icon name={ACTION_ICON[a]} size={16} /><Bi k={actionKey(a, request.status)} />
          </button>
        ))}
      </div>
      {action === 'deliver' && <DeliverDialog request={props.request} onChange={props.onChange} close={() => setAction(null)} />}
      {action === 'accept' && <AcceptDialog request={props.request} onChange={props.onChange} close={() => setAction(null)} />}
      {action && action !== 'deliver' && action !== 'accept' && <ActionDialog {...props} action={action} close={() => setAction(null)} />}
    </>
  );
}

/** Priority changes at once; the server hears of it after 5 seconds unless "Hoàn tác" is pressed. */
function PriorityPicker({ request }: { request: RequestDetail }) {
  const undoable = useUndo();
  const choose = (priority: Priority) => {
    if (priority === request.priority) return;
    void undoable({
      requestId: request.id, text: `Đã đổi mức ưu tiên thành ${PRIORITY_LABELS[priority]}`,
      optimistic: (current) => withPriority(current, priority),
      commit: (keepalive) => api.setPriority(request.id, priority, keepalive),
    });
  };
  return (
    <Field label={<Bi k="sp.priority" />}>
      <select className="select" aria-label={both('sp.priority')} value={request.priority} onChange={(e) => choose(e.target.value as Priority)}>
        {PRIORITIES.map((p) => <option key={p} value={p}>{t(`prio.${p}`)}</option>)}
      </select>
    </Field>
  );
}

type FlagProps = {
  label: Key;
  checked: boolean;
  save: (next: boolean) => Promise<RequestDetail>;
  onChange: Props['onChange'];
};

/** One owner switch on the request (everyone sees the mark as a chip in the header). */
function Flag({ label, checked, save, onChange }: FlagProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const flip = async (next: boolean): Promise<void> => {
    setBusy(true);
    try {
      onChange(await save(next));
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <label className="row">
      <input type="checkbox" checked={checked} disabled={busy} onChange={(e) => void flip(e.target.checked)} />
      <Bi k={label} />
    </label>
  );
}

/** "Gỡ chặn" (RT-0561) and "Bắt buộc iMac xử lý" (RT-0427): the owner switches them here. */
function OwnerFlags({ request, onChange }: Props) {
  return (
    <>
      <Flag
        label="sp.unblocker"
        checked={request.unblocker}
        save={(next) => api.setUnblocker(request.id, next)}
        onChange={onChange}
      />
      <Flag
        label="sp.imac"
        checked={request.requires_imac}
        save={(next) => api.setRequiresImac(request.id, next)}
        onChange={onChange}
      />
    </>
  );
}

export function SidePanel(props: Props) {
  const { request } = props;
  const me = useMe();
  const staff = me.user.role === 'owner';
  const [action, setAction] = useState<Action | null>(null);
  const [dialog, setDialog] = useState<'estimate' | 'work' | null>(null);
  const actions = visibleActions(request);
  const live = request.tasks_total;
  const percent = live > 0 ? Math.round((request.tasks_done / live) * 100) : 0;
  const logged = request.work_logs.reduce((sum, log) => sum + log.amount_vnd, 0);
  const loggedHours = request.work_logs.reduce((sum, log) => sum + (log.hours ?? 0), 0);
  return (
    <aside className="sticky">
      {staff && <AssistPanel requestId={request.id} />}
      {actions.length > 0 && (
        <section className="card actions-card">
          <div className="card-head"><h2><Bi k="sp.actions" /></h2></div>
          <div className="card-body stack-s">
            {actions.map((a) => (
              <button key={a} type="button" className={`btn block ${toneOf(a, actions)}`} onClick={() => setAction(a)}><Bi k={actionKey(a, request.status)} /></button>
            ))}
                </div>
        </section>
      )}

      <section className="card">
        <div className="card-head"><h2><Bi k="sp.progress" /></h2></div>
        <div className="card-body stack">
          {request.can_edit && <PriorityPicker request={request} />}
          {staff && !TERMINAL_STATUSES.includes(request.status) && <OwnerFlags {...props} />}
          {live > 0 && (
            <div className="stack-s">
              <div className="spread"><span className="muted"><Bi k="sp.tasks" /></span><span className="num"><Bi k="sp.tasksDone" vars={{ done: request.tasks_done, total: live }} /></span></div>
              <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={both('sp.taskBar')}><i style={{ width: `${percent}%` }} /></div>
            </div>
          )}
          <dl className="kv">
            <dt><Bi k="sp.estimate" /></dt><dd className="num">{hours(request.estimate_hours)}</dd>
            <dt><Bi k="sp.estimatedCost" /></dt><dd className="num">{vnd(request.estimate_cost_vnd)}</dd>
            <dt><Bi k="sp.plannedShort" /></dt><dd className="num">{day(request.planned_date)}{request.planned_by === 'ai' && <span className="muted small"> · <AiMark /> <Bi k="sp.aiPlanned" /></span>}</dd>
            <dt><Bi k="sp.done" /></dt><dd className="num">{hours(loggedHours)}</dd>
            <dt><Bi k="sp.loggedCost" /></dt><dd className="num">{vnd(logged)}</dd>
          </dl>
          <ForecastRow request={request} onEdit={staff ? () => setDialog('estimate') : undefined} />
          {staff && (
            <div className="row">
              <button type="button" className="btn sm" onClick={() => setDialog('estimate')}><Bi k="sp.editEstimate" /></button>
              <button type="button" className="btn sm" onClick={() => setDialog('work')}><Bi k="sp.logWork" /></button>
            </div>
          )}
          {request.work_logs.length > 0 && (
            <ul className="timeline">
              {request.work_logs.map((log) => (
                <li key={log.id}>
                  <div>{log.description}</div>
                  <div className="hint num">{WORK_KIND_LABELS[log.kind]}{log.hours !== null ? ` · ${hours(log.hours)}` : ''} · {vnd(log.amount_vnd)}</div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {action === 'deliver' && <DeliverDialog request={props.request} onChange={props.onChange} close={() => setAction(null)} />}
      {action === 'accept' && <AcceptDialog request={props.request} onChange={props.onChange} close={() => setAction(null)} />}
      {action && action !== 'deliver' && action !== 'accept' && <ActionDialog {...props} action={action} close={() => setAction(null)} />}
      {dialog === 'estimate' && <EstimateDialog {...props} close={() => setDialog(null)} />}
      {dialog === 'work' && <WorkDialog {...props} close={() => setDialog(null)} />}
    </aside>
  );
}
