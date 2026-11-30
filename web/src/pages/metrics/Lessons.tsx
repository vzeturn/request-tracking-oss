import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, type Lesson } from '../../api';
import { Empty, Failed, Loading } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import type { Key } from '../../i18n';

const SOURCE: Record<Lesson['source'], Key> = { reopen: 'les.reopen', sendback: 'les.sendback', health_fix: 'les.healthFix' };
const TARGET: Record<Lesson['target'], Key> = { rule: 'les.tRule', brief: 'les.tBrief', health_check: 'les.tHealth', code: 'les.tCode' };
const REPEAT = 3;
const day = (iso: string): string => new Date(iso).toLocaleDateString('vi-VN');

interface LessonsProps { project: string }

/** Lesson book (RT-0507): the rework patterns of a project, the rule each proposes, and the fix filed at 3 repeats. */
export function Lessons({ project }: LessonsProps) {
  const book = useQuery({ queryKey: ['lessons', project], queryFn: () => api.lessons(project) });
  if (book.isPending) return <Loading lines={6} />;
  if (book.error) return <Failed error={book.error} retry={() => void book.refetch()} />;
  const { patterns, lessons, week_cost_usd: cost } = book.data;
  return (
    <>
      <p className="hint">
        <Bi k="les.lead" vars={{ n: REPEAT, cost: cost.toFixed(3) }} />
      </p>
      <h3 className="perf-sub"><Bi k="les.patterns" /></h3>
      <div className="card">
        {patterns.length === 0 ? <Empty title={<Bi k="les.none" />} /> : patterns.map((p) => (
          <div className="dr" key={`${p.project_id}/${p.pattern}`}>
            <div className="m">
              <div className="t">{p.title || p.pattern}</div>
              <div className="sub">{p.project_id} · <code>{p.pattern}</code> · <Bi k="les.last" vars={{ day: day(p.last_at) }} /></div>
              {p.rule && <div className="sub"><Bi k="les.rule" /> {p.rule}</div>}
            </div>
            <div className="amt num">{p.hits}/{REPEAT}
              <div className="sub">{p.fix_request_id ? <Link to={`/r/${p.fix_request_id}`}><Bi k="les.fixFiled" /></Link> : <Bi k="les.repeats" />}</div>
            </div>
          </div>
        ))}
      </div>
      <h3 className="perf-sub"><Bi k="les.recent" /></h3>
      <div className="card">
        {lessons.length === 0 ? <Empty title={<Bi k="les.none" />} /> : lessons.map((l) => (
          <div className="dr" key={l.id}>
            <div className="m">
              <div className="t"><Link to={`/r/${l.request_id}`}>{l.code}</Link> · {l.title}</div>
              <div className="sub"><Bi k={SOURCE[l.source]} /> · <Bi k="les.fixIn" /> <Bi k={TARGET[l.target]} /> · {day(l.created_at)}</div>
              {l.cause && <div className="sub"><Bi k="les.cause" /> {l.cause}</div>}
            </div>
            <div className="amt num"><code>{l.pattern}</code></div>
          </div>
        ))}
      </div>
    </>
  );
}
