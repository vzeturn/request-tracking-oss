import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, type RoadmapItem, type RoadmapRequest, type RoadmapStatus } from '../api';
import { Failed, Loading } from '../components/ui';
import './roadmap.css';
import { Bi } from '../i18n/Bi';
import { both, t, type Key } from '../i18n';

const STATUS: Record<RoadmapStatus, { label: Key; tone: string }> = {
  done: { label: 'rm.doneLabel', tone: 'done' },
  doing: { label: 'rm.doing', tone: 'doing' },
  wait: { label: 'rm.wait', tone: 'wait' },
  todo: { label: 'rm.todo', tone: '' },
  proposed: { label: 'rm.proposed', tone: 'wait' },
  new: { label: 'rm.new', tone: 'cancelled' },
};
const WAITING: Record<string, Key> = { owner: 'rm.w.owner', partner: 'rm.w.partner', scheduled: 'rm.w.scheduled', hub: 'rm.w.hub' };

const code = (id: number): string => `RT-${String(id).padStart(4, '0')}`;

function RequestLinks({ requests }: { requests: RoadmapRequest[] }) {
  return (
    <span className="rm-links">
      {requests.map((r) => <Link key={r.id} className="num" to={`/r/${r.id}`} title={r.title}>{code(r.id)}</Link>)}
    </span>
  );
}

function Item({ item }: { item: RoadmapItem }) {
  const st = STATUS[item.status];
  return (
    <li className="rm-item">
      <span><span className={`pill ${st.tone}`}><Bi k={st.label} />{item.waiting_on && <> · {WAITING[item.waiting_on] ? <Bi k={WAITING[item.waiting_on]!} /> : item.waiting_on}</>}</span></span>
      <div className="rm-text">
        <div>{item.text} {item.origin === 'ai' && <span className="rm-ai" title={item.evidence || undefined}><Bi k="rm.aiItem" /></span>}</div>
        <span className="rm-links">
          {item.requests.length > 0 && <RequestLinks requests={item.requests} />}
          {item.tags.map((t) => <span key={t} className={`rm-tag ${t.startsWith('f:') ? 'f' : ''}`}>{t.replace(/^[sf]:/, '')}</span>)}
        </span>
      </div>
    </li>
  );
}

export function RoadmapPage() {
  const roadmap = useQuery({ queryKey: ['roadmap'], queryFn: api.roadmap, refetchInterval: 60_000 });
  const view = roadmap.data;
  const pct = view && view.total ? Math.round((view.done / view.total) * 100) : 0;
  return (
    <div className="page">
      <header className="spread page-head list-head">
        <div>
          <h1><Bi k="nav.roadmap" /></h1>
          <p><Bi k="rm.lead" /></p>
        </div>
        <div className="page-cta head-actions">
          {/* The deployment's shareable copy of the roadmap (RT-0562); the hub names it (RT-1541), none = no button. */}
          {view?.artifact_url && <a className="btn" href={view.artifact_url} target="_blank" rel="noopener noreferrer" title={t('rm.artifactTip')}><Bi k="rm.artifact" /></a>}
        </div>
      </header>
      {roadmap.isPending ? <Loading lines={6} /> : roadmap.error ? <Failed error={roadmap.error} retry={() => void roadmap.refetch()} /> : view && (
        <>
          <section className="card rm-summary" aria-label={both('rm.progress')}>
            <b className="num">{view.done}/{view.total} <Bi k="rm.itemsDone" /></b>
            <div className="bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={both('rm.doneRate')}><i style={{ width: `${pct}%` }} /></div>
            <span className="rm-meta"><Bi k={view.current_stage === null ? 'rm.allDone' : 'rm.atStage'} vars={{ n: view.current_stage ?? '' }} />{view.needs_next_stage && <> · <Bi k="rm.nextThisWeek" /></>}</span>
          </section>
          {view.stages.map((s) => (
            <section key={s.id} className={`card rm-stage ${s.seq === view.current_stage ? 'current' : ''}`}>
              <div className="card-head">
                <h2>{s.name} · {s.theme}</h2>
                <span className="rm-meta">{s.horizon} · <span className="num">{s.done}/{s.total}</span> <Bi k="rm.done" />{s.origin === 'ai' && <> · <Bi k="rm.aiStage" /></>}</span>
              </div>
              {s.gate && <p className="rm-gate"><Bi k="rm.gate" /> {s.gate}</p>}
              <ul className="rm-items">{s.items.map((i) => <Item key={i.id} item={i} />)}</ul>
            </section>
          ))}
          {view.off_roadmap.length > 0 && (
            <section className="card rm-stage">
              <div className="card-head"><h2><Bi k="rm.offRoadmap" /></h2><span className="rm-meta num">{view.off_roadmap.length} <Bi k="rm.open" /></span></div>
              <ul className="rm-items">
                {view.off_roadmap.map((r) => (
                  <li key={r.id} className="rm-item">
                    <span><span className={`pill ${r.status === 'in_progress' ? (r.waiting_on ? 'wait' : 'doing') : ''}`}><Bi k={r.status === 'in_progress' ? (r.waiting_on ? WAITING[r.waiting_on] ?? 'rm.wait' : 'rm.doing') : 'rm.todo'} /></span></span>
                    <div className="rm-text"><Link to={`/r/${r.id}`}><span className="num">{code(r.id)}</span> {r.title}</Link></div>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}
