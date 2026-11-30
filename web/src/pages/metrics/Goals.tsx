import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, api } from '../../api';
import {
  GOAL_METRICS, METRIC_OPTIONS, STATUS_LABELS, goalsApi, type GoalInput, type GoalMetric, type GoalStatus, type GoalView,
} from '../../goals-api';
import { Dialog, Empty, Failed, Field, Loading, day, errorText, useToast } from '../../components/ui';
import { GoalChart } from './GoalChart';
import { Bi } from '../../i18n/Bi';
import { t } from '../../i18n';

const TONE: Record<GoalStatus, string> = { open: 'rate-high', reached: 'rate-elite', budget_exhausted: 'rate-medium', expired: 'rate-low', closed: 'rate-none' };
const usd = (v: number): string => `$${v.toFixed(2)}`;
const valueText = (metric: GoalMetric, v: number | null): string => {
  if (v === null) return t('goal.notMeasured');
  return METRIC_OPTIONS[metric]?.rate ? `${(v * 100).toLocaleString('vi-VN', { maximumFractionDigits: 1 })}%` : v.toLocaleString('vi-VN', { maximumFractionDigits: 2 });
};
const inDays = (n: number): string => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

function GoalDialog({ goal, close }: { goal: GoalView | null; close: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects() });
  const [form, setForm] = useState<GoalInput>(goal ? {
    project_id: goal.project_id, title: goal.title, metric: goal.metric, direction: goal.direction, target: goal.target,
    deadline: goal.deadline, budget_usd: goal.budget_usd, approval: goal.approval,
  } : { project_id: '', title: '', metric: 'open_incidents', direction: 'down', target: 0, deadline: inDays(30), budget_usd: 2, approval: 'owner' });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof GoalInput>(key: K, value: GoalInput[K]) => setForm((f) => ({ ...f, [key]: value }));
  const rate = METRIC_OPTIONS[form.metric]?.rate === true;
  const save = async () => {
    setBusy(true);
    try {
      if (goal) {
        const { project_id: _p, metric: _m, ...patch } = form;
        await goalsApi.update(goal.id, patch);
      } else {
        await goalsApi.create(form);
      }
      void queryClient.invalidateQueries({ queryKey: ['goals'] });
      toast(goal ? 'Đã lưu mục tiêu.' : 'Đã tạo mục tiêu. Hub đo chỉ số mỗi ngày và lập kế hoạch mỗi tuần.');
      close();
    } catch (error) {
      setFields(error instanceof ApiError ? error.fields ?? {} : {});
      toast(errorText(error), true);
    } finally { setBusy(false); }
  };
  return (
    <Dialog title={<Bi k={goal ? 'goal.edit' : 'goal.create'} />} onClose={close} footer={(
      <>
        <button type="button" className="btn ghost" onClick={close}><Bi k="btn.close" /></button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}><Bi k={goal ? 'btn.save' : 'goal.createShort'} /></button>
      </>
    )}>
      <Field label={<Bi k="goal.name" />} required error={fields.title} hint={<Bi k="goal.titleHint" />}>
        <input className="input" value={form.title} maxLength={200} onChange={(e) => set('title', e.target.value)} />
      </Field>
      <Field label={<Bi k="goal.project" />} required error={fields.project_id} hint={goal ? <Bi k="goal.fixed" /> : undefined}>
        <select className="select" value={form.project_id} disabled={goal !== null} onChange={(e) => set('project_id', e.target.value)}>
          <option value="" disabled>{t('goal.pickProject')}</option>
          {(projects.data ?? []).filter((p) => p.active).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </Field>
      <Field label={<Bi k="goal.metric" />} required error={fields.metric} hint={<Bi k="goal.metricHint" />}>
        <select className="select" value={form.metric} disabled={goal !== null} onChange={(e) => {
          const metric = e.target.value as GoalMetric;
          setForm((f) => ({ ...f, metric, direction: METRIC_OPTIONS[metric].better }));
        }}>
          {GOAL_METRICS.map((m) => <option key={m} value={m}>{METRIC_OPTIONS[m].label}</option>)}
        </select>
      </Field>
      <Field label={<Bi k="goal.direction" />} required>
        <select className="select" value={form.direction} onChange={(e) => set('direction', e.target.value as GoalInput['direction'])}>
          <option value="down">{t('goal.down')}</option>
          <option value="up">{t('goal.up')}</option>
        </select>
      </Field>
      <Field label={<Bi k="goal.target" />} required error={fields.target} hint={rate ? <Bi k="goal.rateHint" /> : undefined}>
        <input className="input" type="number" min={0} step="any" value={form.target} onChange={(e) => set('target', Number(e.target.value))} />
      </Field>
      <Field label={<Bi k="goal.deadline" />} required error={fields.deadline}>
        <input className="input" type="date" value={form.deadline} min={inDays(1)} onChange={(e) => set('deadline', e.target.value)} />
      </Field>
      <Field label={<Bi k="goal.budgetUsd" />} required error={fields.budget_usd} hint={<Bi k="goal.budgetHint" />}>
        <input className="input" type="number" min={0.5} max={20} step={0.5} value={form.budget_usd} onChange={(e) => set('budget_usd', Number(e.target.value))} />
      </Field>
      <Field label={<Bi k="goal.childApproval" />} required>
        <select className="select" value={form.approval} onChange={(e) => set('approval', e.target.value as GoalInput['approval'])}>
          <option value="owner">{t('goal.byOwner')}</option>
          <option value="policy">{t('goal.byPolicy')}</option>
        </select>
      </Field>
    </Dialog>
  );
}

function GoalCard({ goal, edit }: { goal: GoalView; edit: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const final = goal.status === 'reached' || goal.status === 'closed';
  const close = async () => {
    if (!window.confirm(`Đóng mục tiêu "${goal.title}"? Hub sẽ ngừng đo và lập kế hoạch; việc con giữ nguyên.`)) return;
    setBusy(true);
    try {
      await goalsApi.close(goal.id);
      void queryClient.invalidateQueries({ queryKey: ['goals'] });
      toast('Đã đóng mục tiêu.');
    } catch (error) {
      toast(errorText(error), true);
    } finally { setBusy(false); }
  };
  return (
    <article className="card goal-card">
      <header className="goal-head">
        <div>
          <h3>{goal.title}</h3>
          <div className="sub">{goal.project_name} · {goal.metric_label}</div>
        </div>
        <span className={`rate ${TONE[goal.status]}`}>{STATUS_LABELS[goal.status]}</span>
      </header>
      <dl className="goal-facts">
        <div><dt><Bi k="goal.current" /></dt><dd className="num">{valueText(goal.metric, goal.last_value)}</dd></div>
        <div><dt><Bi k="goal.tgt" /></dt><dd className="num">{goal.direction === 'down' ? '≤' : '≥'} {valueText(goal.metric, goal.target)}</dd></div>
        <div><dt><Bi k="goal.baseline" /></dt><dd className="num">{valueText(goal.metric, goal.baseline)}</dd></div>
        <div><dt><Bi k="goal.deadline" /></dt><dd>{day(`${goal.deadline}T00:00:00+07:00`)}</dd></div>
        <div><dt><Bi k="goal.budget" /></dt><dd className="num">{usd(goal.spent_usd)} / {usd(goal.budget_usd)}</dd></div>
        <div><dt><Bi k="goal.approval" /></dt><dd><Bi k={goal.approval === 'owner' ? 'goal.owner' : 'goal.policy'} /></dd></div>
      </dl>
      {goal.status_note && <p className="hint">{goal.status_note}</p>}
      <GoalChart samples={goal.samples} target={goal.target} label="goal.daily" />
      <details className="metric-method">
        <summary><Bi k="goal.children" vars={{ n: goal.children.length, open: goal.open_children }} /></summary>
        {goal.children.length === 0 ? <p><Bi k="goal.noChildren" /></p> : (
          <ul className="goal-children">
            {goal.children.map((c) => (
              <li key={c.id}><Link to={`/r/${c.id}`}>{c.code}</Link> {c.title}<div className="sub"><Bi k="goal.reason" /> {c.reason}</div></li>
            ))}
          </ul>
        )}
      </details>
      {!final && (
        <div className="goal-actions">
          <button type="button" className="btn ghost sm" onClick={edit}><Bi k="btn.edit" /></button>
          <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void close()}><Bi k="goal.close" /></button>
        </div>
      )}
    </article>
  );
}

/**
 * Goals tab (RT-0520, owner only): measurable goals per project with their daily progress line, AI budget and the child
 * requests the weekly planner proposed with a reason.
 */
export function Goals() {
  const goals = useQuery({ queryKey: ['goals'], queryFn: () => goalsApi.list() });
  const [editing, setEditing] = useState<GoalView | null | 'new'>(null);
  return (
    <>
      <div className="goal-intro">
        <p className="hint">
          <Bi k="goal.intro" />
        </p>
        <button type="button" className="btn primary sm" onClick={() => setEditing('new')}><Bi k="goal.create" /></button>
      </div>
      {goals.isPending ? <Loading lines={4} /> : goals.error ? <Failed error={goals.error} retry={() => void goals.refetch()} /> : (
        goals.data.length === 0 ? <div className="card"><Empty title={<Bi k="goal.none" />} /></div> : (
          <div className="goal-list">{goals.data.map((g) => <GoalCard key={g.id} goal={g} edit={() => setEditing(g)} />)}</div>
        )
      )}
      {editing !== null && <GoalDialog goal={editing === 'new' ? null : editing} close={() => setEditing(null)} />}
    </>
  );
}
