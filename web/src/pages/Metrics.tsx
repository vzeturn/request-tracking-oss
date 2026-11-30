import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useMe } from '../App';
import { Icon } from '../components/Icon';
import { Failed, Loading } from '../components/ui';
import { AiMetrics } from './metrics/AiMetrics';
import { Autonomy } from './metrics/Autonomy';
import { Lessons } from './metrics/Lessons';
import { PerformanceView } from './metrics/Performance';
import { Summary } from './metrics/Summary';
import { Value } from './metrics/Value';
import { ProjectSlo } from './metrics/ProjectSlo';
import { Goals } from './metrics/Goals';
import { Growth } from './metrics/Growth';
import './metrics/metrics.css';
import { Bi } from '../i18n/Bi';
import { both, t, type Key } from '../i18n';

type Tab = 'report' | 'summary' | 'value' | 'goals' | 'ai' | 'lessons' | 'autonomy' | 'slo' | 'growth';
const TABS: { id: Tab; label: Key; icon: 'chart' | 'report' | 'sparkle' | 'doc'; ownerOnly?: boolean }[] = [
  { id: 'report', label: 'mx.tab.report', icon: 'chart' },
  { id: 'summary', label: 'mx.tab.summary', icon: 'report' },
  { id: 'value', label: 'mx.tab.value', icon: 'report' },
  { id: 'goals', label: 'mx.tab.goals', icon: 'chart', ownerOnly: true },
  { id: 'ai', label: 'mx.tab.ai', icon: 'sparkle', ownerOnly: true },
  { id: 'lessons', label: 'mx.tab.lessons', icon: 'doc', ownerOnly: true },
  { id: 'autonomy', label: 'mx.tab.autonomy', icon: 'chart', ownerOnly: true },
  { id: 'slo', label: 'mx.tab.slo', icon: 'chart', ownerOnly: true },
  { id: 'growth', label: 'mx.tab.growth', icon: 'chart', ownerOnly: true },
];

/** Delivery performance from the real request history, a printable summary for the partner, and the owner's AI costs. */
export function Metrics() {
  const { user } = useMe();
  const [params, setParams] = useSearchParams();
  const tabs = TABS.filter((t) => !t.ownerOnly || user.role === 'owner');
  const tab = tabs.find((t) => t.id === params.get('tab'))?.id ?? 'report';
  const filter = { from: params.get('from') ?? '', to: params.get('to') ?? '', project: params.get('project') ?? '' };
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects() });
  const report = useQuery({
    queryKey: ['performance', filter], queryFn: () => api.performance(filter), placeholderData: keepPreviousData, enabled: tab === 'report' || tab === 'summary',
  });
  const set = (key: string, value: string): void => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    setParams(next, { replace: true });
  };
  const projectName = projects.data?.find((p) => p.id === filter.project)?.name ?? t('nav.allProjects');

  return (
    <div className="page perf-page">
      <header className="page-head no-print">
        <h1><Bi k="nav.metrics" /></h1>
        <p><Bi k="mx.lead" /></p>
      </header>

      <div className="dtabs-bar no-print" role="tablist" aria-label={both('mx.parts')}>
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className="dtab" onClick={() => set('tab', t.id === 'report' ? '' : t.id)}>
            <Icon name={t.icon} size={14} /><Bi k={t.label} />
          </button>
        ))}
      </div>

      {tab !== 'ai' && tab !== 'value' && tab !== 'goals' && tab !== 'slo' && (
        <div className="card toolbar perf-filters no-print">
          <label className="perf-field"><span className="hint"><Bi k="mx.project" /></span>
            <select className="select" value={filter.project} onChange={(e) => set('project', e.target.value)}>
              <option value="">{t('nav.allProjects')}</option>
              {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          {tab !== 'lessons' && tab !== 'autonomy' && tab !== 'growth' && <>
          <label className="perf-field"><span className="hint"><Bi k="mx.from" /></span>
            <input className="input" type="date" value={filter.from || report.data?.from || ''} max={filter.to || undefined} onChange={(e) => set('from', e.target.value)} />
          </label>
          <label className="perf-field"><span className="hint"><Bi k="mx.to" /></span>
            <input className="input" type="date" value={filter.to || report.data?.to || ''} min={filter.from || undefined} onChange={(e) => set('to', e.target.value)} />
          </label>
          </>}
          {(filter.from || filter.to || filter.project) && (
            <button type="button" className="btn ghost sm" onClick={() => setParams(tab === 'report' ? {} : { tab }, { replace: true })}><Bi k="mx.reset" /></button>
          )}
        </div>
      )}

      {tab === 'value' ? <Value /> : tab === 'slo' ? <ProjectSlo /> : tab === 'growth' ? <Growth project={filter.project} /> : tab === 'goals' ? <Goals /> : tab === 'ai' ? <AiMetrics /> : tab === 'lessons' ? <Lessons project={filter.project} /> : tab === 'autonomy' ? <Autonomy project={filter.project} projectName={projectName} /> : report.isPending ? <Loading lines={6} /> : report.error ? (
        <Failed error={report.error} retry={() => void report.refetch()} />
      ) : tab === 'summary' ? <Summary report={report.data} projectName={projectName} /> : <PerformanceView report={report.data} />}
    </div>
  );
}
