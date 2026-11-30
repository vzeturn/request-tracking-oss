import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, type AiGrowthWeekView, type DemoDimension, type DemoProjectTrend, type GrowthReport } from '../../api';
import { Empty, Failed, Loading } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { both, t, type Key } from '../../i18n';

const DIMS: DemoDimension[] = ['design_system', 'ux_flows', 'function', 'a11y', 'perf'];
const DIM: Record<DemoDimension, Key> = { design_system: 'gr.d.design_system', ux_flows: 'gr.d.ux_flows', function: 'gr.d.function', a11y: 'gr.d.a11y', perf: 'gr.d.perf' };
const signed = (v: number | null): string => (v === null ? '—' : v > 0 ? `+${v}` : String(v));
const pctText = (v: number | null): string => (v === null ? '—' : `${v}%`);
const vnd = (v: number | null): string => (v === null ? '—' : `${Math.round(v).toLocaleString('vi-VN')} ₫`);
const tone = (score: number | null, below: number): string => (score === null ? 'rate-none' : score >= 90 ? 'rate-elite' : score >= below ? 'rate-high' : score >= 60 ? 'rate-medium' : 'rate-low');
const codeId = (code: string): number => Number(code.replace(/^RT-/, ''));

const W = 600;
const H = 140;
const PAD_TOP = 12;
const PAD_BOTTOM = 22;

/** One series, score 0-100 per week, oldest on the left; the dashed line is file_below. The weekly table is the text view. */
function ScoreBars({ project, weeks, below }: { project: string; weeks: DemoProjectTrend['trend']; below: number }) {
  const points = [...weeks].reverse();
  const slot = W / Math.max(1, points.length);
  const bar = Math.max(4, Math.min(28, slot - 6));
  const plot = H - PAD_TOP - PAD_BOTTOM;
  const y = (v: number) => H - PAD_BOTTOM - (v / 100) * plot;
  return (
    <figure className="trend gr-chart">
      <figcaption><Bi k="gr.chart" vars={{ project }} /><span className="hint"> · <Bi k="gr.threshold" vars={{ n: below }} /></span></figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={both('gr.chartAria', { project })}>
        <line x1="0" x2={W} y1={H - PAD_BOTTOM} y2={H - PAD_BOTTOM} className="trend-axis" />
        {points.map((p, i) => {
          const h = p.score === null ? 0 : Math.max(2, (p.score / 100) * plot);
          return (
            <g key={p.week} className="trend-slot">
              <rect x={i * slot} y={0} width={slot} height={H} fill="transparent">
                <title>{`${p.week}: ${p.score === null ? t('gr.unmeasured') : `${p.score}/100`}${p.weakest ? ` · ${t(DIM[p.weakest])}` : ''}`}</title>
              </rect>
              {h > 0 && <rect className="trend-bar" x={i * slot + (slot - bar) / 2} y={H - PAD_BOTTOM - h} width={bar} height={h} rx={Math.min(4, bar / 2)} />}
              <text x={i * slot + slot / 2} y={H - 6} textAnchor="middle" className="trend-label">{p.week.slice(5)}</text>
            </g>
          );
        })}
        <line x1="0" x2={W} y1={y(below)} y2={y(below)} className="trend-axis gr-limit" />
      </svg>
    </figure>
  );
}

function ProjectCard({ p, report }: { p: DemoProjectTrend; report: GrowthReport }) {
  const max = report.scorecards.rubric.dimensions;
  const below = report.config.file_below;
  const latest = p.trend[0];
  return (
    <section className="perf-section">
      <div className="perf-head">
        <h2>{p.project}</h2>
        <span className={`rate ${tone(p.summary.latest, below)}`}>{p.summary.latest ?? '—'}/100</span>
        <span className="hint"><Bi k="gr.change" vars={{ d: signed(p.summary.delta) }} />{latest?.weakest ? <> · <Bi k="gr.weakest" /> <Bi k={DIM[latest.weakest]} /></> : null}</span>
      </div>
      <ScoreBars project={p.project} weeks={p.trend} below={below} />
      <div className="card table-wrap">
        <table className="table">
          <caption className="sr-only">{both('gr.tableCaption', { project: p.project })}</caption>
          <thead>
            <tr>
              <th scope="col"><Bi k="gr.week" /></th>
              <th scope="col" className="r"><Bi k="gr.score" /></th>
              {DIMS.map((d) => <th key={d} scope="col" className="r"><Bi k={DIM[d]} /><div className="sub">/{max[d]}</div></th>)}
              <th scope="col"><Bi k="gr.filed" /></th>
            </tr>
          </thead>
          <tbody>
            {p.trend.map((w) => (
              <tr key={w.week}>
                <th scope="row" className="num">{w.week}<div className="sub">{w.pages_ok}/{w.pages} <Bi k="gr.pages" /></div></th>
                <td className="r num">{w.score ?? '—'}<div className="sub">{signed(w.delta)}</div></td>
                {DIMS.map((d) => <td key={d} className={`r num${w.weakest === d ? ' gr-weak' : ''}`}>{w.dimensions[d] ?? '—'}</td>)}
                <td>{w.filed.length ? w.filed.map((c) => <Link key={c} className="link num" to={`/r/${codeId(c)}`}>{c}</Link>) : <span className="hint">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {p.latest && p.latest.benchmarks.length > 0 && (
        <p className="hint"><Bi k="gr.leaders" /> {p.latest.benchmarks.map((b, i) => <span key={b.id}>{i > 0 ? ', ' : ''}<a className="link" href={b.source} target="_blank" rel="noreferrer">{b.title}</a></span>)}</p>
      )}
    </section>
  );
}

function AiWeeks({ weeks }: { weeks: AiGrowthWeekView[] }) {
  if (weeks.every((w) => w.finished === 0)) return <Empty title={<Bi k="gr.noAi" />} />;
  return (
    <div className="card table-wrap">
      <table className="table">
        <caption className="sr-only">{both('gr.aiCaption')}</caption>
        <thead>
          <tr>
            <th scope="col"><Bi k="gr.week" /></th>
            <th scope="col" className="r"><Bi k="gr.aiFinished" /></th>
            <th scope="col" className="r"><Bi k="gr.firstPass" /></th>
            <th scope="col" className="r"><Bi k="gr.cost" /></th>
            <th scope="col" className="r"><Bi k="gr.recurring" /></th>
            <th scope="col" className="r"><Bi k="gr.escaped" /></th>
          </tr>
        </thead>
        <tbody>
          {weeks.map((w) => (
            <tr key={w.week}>
              <th scope="row" className="num">{w.week}</th>
              <td className="r num">{w.ai_finished}/{w.finished}<div className="sub">{pctText(w.ai_share_pct)}</div></td>
              <td className="r num">{pctText(w.first_pass.pct)}<div className="sub">{w.first_pass.clean}/{w.first_pass.of}</div></td>
              <td className="r num">{vnd(w.cost.ai_vnd_per_rt)}{w.cost.usd_per_rt !== null && <div className="sub">${w.cost.usd_per_rt.toFixed(3)}</div>}</td>
              <td className="r num" title={w.recurring_defects.items.map((d) => `${d.request} ~ ${d.repeats}`).join(', ') || undefined}>{w.recurring_defects.count}</td>
              <td className="r num">{w.escaped_defects}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Demo growth loop (RT-1407, ADR 0152): weekly demo score trend per project, the upgrades filed, and AI growth per week. */
export function Growth({ project }: { project: string }) {
  const report = useQuery({ queryKey: ['growth', project], queryFn: () => api.growth(project) });
  if (report.isPending) return <Loading lines={6} />;
  if (report.error) return <Failed error={report.error} retry={() => void report.refetch()} />;
  const data = report.data;
  const c = data.config;
  const paused = c.paused || c.filing_paused || data.unreadable !== null;
  return (
    <>
      <p className="hint"><Bi k="gr.lead" vars={{ below: c.file_below, share: Math.round(c.weak_share * 100), per: c.rts_per_project_week, open: c.max_open, usd: c.model_weekly_usd }} /></p>
      {paused && <p className="hint" role="status"><span className="rate rate-medium"><Bi k="gr.paused" /></span></p>}
      {data.scorecards.projects.length === 0
        ? <Empty title={<Bi k="gr.noDemo" />} />
        : <div className="perf-section">{data.scorecards.projects.map((p) => <ProjectCard key={p.project} p={p} report={data} />)}</div>}
      <h3 className="perf-sub"><Bi k="gr.ai" /></h3>
      <AiWeeks weeks={data.ai.weeks} />
    </>
  );
}
