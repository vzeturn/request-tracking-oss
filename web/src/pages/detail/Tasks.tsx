import { useState } from 'react';
import { TASK_STATUSES, TASK_STATUS_LABELS, type RequestDetail, type TaskDto, type TaskStatus } from '@shared';
import { api } from '../../api';
import { useMe } from '../../App';
import { Icon, TASK_ICON } from '../../components/Icon';
import { Dialog, Field, errorText, hours, useToast } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { both, t, tip } from '../../i18n';

export function Tasks({ request, onChange }: { request: RequestDetail; onChange: (next: RequestDetail) => void }) {
  const me = useMe();
  const toast = useToast();
  const staff = me.user.role === 'owner';
  const [title, setTitle] = useState('');
  const [estimate, setEstimate] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState<TaskDto | null>(null);
  const [reason, setReason] = useState('');
  const done = request.tasks.filter((task) => task.status === 'done').length;
  const live = request.tasks.filter((task) => task.status !== 'cancelled').length;

  const run = async (work: () => Promise<RequestDetail>, after?: () => void) => {
    setBusy(true);
    try { onChange(await work()); after?.(); } catch (error) { toast(errorText(error), true); } finally { setBusy(false); }
  };
  const setStatus = (task: TaskDto, status: TaskStatus) => {
    if (status === 'cancelled') { setReason(''); setCancelling(task); return; }
    void run(() => api.updateTask(task.id, { status }));
  };

  if (request.tasks.length === 0 && !staff) return null;
  return (
    <section className="card">
      <div className="card-head">
        <h2><Bi k="tk.title" /></h2>
        {live > 0 && <span className="chip num" role="img" data-tip={tip('tk.count', { done, total: live })} aria-label={both('tk.count', { done, total: live })}><Icon name="checkCircle" size={14} /><span aria-hidden="true">{done}/{live}</span></span>}
      </div>
      {request.tasks.length === 0 ? <div className="card-body"><p className="hint"><Bi k="tk.none" /></p></div> : (
        <div>
          {request.tasks.map((task) => (
            <div key={task.id} className={`task ${task.status}`}>
              <span className={`task-icon ${task.status}`} role="img" data-tip={tip(`task.${task.status}`)} aria-label={both(`task.${task.status}`)}><Icon name={TASK_ICON[task.status]} size={18} /></span>
              <div className="grow">
                <div className="task-title">{task.title}</div>
                {task.note && <div className="hint pre">{task.note}</div>}
              </div>
              {task.estimate_hours !== null && <span className="muted small num">{hours(task.estimate_hours)}</span>}
              {staff ? (
                <select className="select compact" value={task.status} disabled={busy} aria-label={both('tk.status', { name: task.title })} onChange={(e) => setStatus(task, e.target.value as TaskStatus)}>
                  {TASK_STATUSES.map((s) => <option key={s} value={s}>{TASK_STATUS_LABELS[s]}</option>)}
                </select>
              ) : <span className={`pill ${task.status}`}><Icon name={TASK_ICON[task.status]} size={14} />{TASK_STATUS_LABELS[task.status]}</span>}
            </div>
          ))}
        </div>
      )}
      {staff && (
        <form className="composer task-composer" onSubmit={(e) => { e.preventDefault(); void run(() => api.addTask(request.id, { title, estimate_hours: estimate === '' ? undefined : Number(estimate) }), () => { setTitle(''); setEstimate(''); }); }}>
          <input className="input" placeholder={t('tk.addPh')} value={title} onChange={(e) => setTitle(e.target.value)} aria-label={both('tk.name')} />
          <input className="input num" type="number" min="0" step="0.25" placeholder={t('tk.hoursPh')} value={estimate} onChange={(e) => setEstimate(e.target.value)} aria-label={both('tk.hours')} />
          <button className="btn" disabled={busy || title.trim().length < 3}><Bi k="btn.add" /></button>
        </form>
      )}
      {cancelling && (
        <Dialog title={<Bi k="tk.cancel" />} onClose={() => setCancelling(null)} footer={(
          <>
            <button className="btn ghost" onClick={() => setCancelling(null)}><Bi k="btn.close" /></button>
            <button className="btn danger" disabled={busy || reason.trim().length < 3} onClick={() => void run(() => api.updateTask(cancelling.id, { status: 'cancelled', note: reason }), () => setCancelling(null))}><Bi k="tk.cancel" /></button>
          </>
        )}>
          <p>{cancelling.title}</p>
          <Field label={<Bi k="tk.reason" />} required hint={<Bi k="tk.reasonHint" />}><textarea className="textarea" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        </Dialog>
      )}
    </section>
  );
}
