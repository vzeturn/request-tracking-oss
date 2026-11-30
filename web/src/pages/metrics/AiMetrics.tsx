import { useQuery } from '@tanstack/react-query';
import { api, type AiMetricRow, type EffortStats, type KeyBudgetView, type ReviewStats, type RouteStatRow } from '../../api';
import { Empty, Failed, Loading } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { t, type Key } from '../../i18n';

const KIND: Record<AiMetricRow['kind'], Key> = { triage: 'aim.k.triage', intake: 'aim.k.intake', brief: 'aim.k.brief',
  ops: 'aim.k.ops', accept: 'aim.k.accept', improve: 'aim.k.improve', customer: 'aim.k.customer', health: 'aim.k.health', lesson: 'aim.k.lesson', assist: 'aim.k.assist', report: 'aim.k.report', goal: 'aim.k.goal',
};
const pct = (v: number): string => `${Math.round(v * 100)}%`;
const usd = (v: number): string => `$${v.toFixed(v < 1 ? 3 : 2)}`;

function KindRow({ label, row }: { label: Key; row: AiMetricRow }) {
  return (
    <div className="dr">
      <div className="m">
        <div className="t"><Bi k={label} /></div>
        <div className="sub"><Bi k="aim.kindSub" vars={{ n: row.calls, hit: pct(row.hit_ratio), list: usd(row.list_cost_usd) }} /></div>
      </div>
      <div className="amt num">{usd(row.cost_usd)}<div className="sub"><Bi k="aim.saved" vars={{ p: pct(row.saving) }} /></div></div>
    </div>
  );
}

/** Independent review of lead-session work (RT-0362): how often the first review passes and how many rounds it takes. */
function Reviews({ stats }: { stats: ReviewStats }) {
  const rounds = (v: number | null): string => (v === null ? '—' : v.toFixed(1));
  return (
    <>
      <h3 className="perf-sub"><Bi k="aim.reviews" /></h3>
      <div className="card">
        {stats.reviewed === 0
          ? <Empty title={<Bi k="aim.noReviews" />} />
          : [{ project_id: t('nav.allProjects'), ...stats }, ...stats.by_project].map((p) => (
            <div className="dr" key={p.project_id}>
              <div className="m">
                <div className="t">{p.project_id}</div>
                <div className="sub"><Bi k="aim.reviewSub" vars={{ n: p.reviewed, first: p.first_round, avg: rounds(p.avg_rounds) }} /></div>
              </div>
              <div className="amt num">{p.passed}/{p.reviewed}<div className="sub"><Bi k="aim.passed" /></div></div>
            </div>
          ))}
      </div>
    </>
  );
}

/** What each cloud-delivered request took (RT-0476): median minutes from grant to delivery and review rounds. */
function Effort({ stats }: { stats: EffortStats }) {
  const value = (v: number | null, unit: string): string => (v === null ? '—' : `${v}${unit}`);
  return (
    <>
      <h3 className="perf-sub"><Bi k="aim.effort" /></h3>
      <div className="card">
        {stats.delivered === 0
          ? <Empty title={<Bi k="aim.noEffort" />} />
          : [{ project_id: t('nav.allProjects'), ...stats }, ...stats.by_project].map((p) => (
            <div className="dr" key={p.project_id}>
              <div className="m">
                <div className="t">{p.project_id}</div>
                <div className="sub"><Bi k="aim.effortSub" vars={{ n: p.delivered, avg: value(p.avg_rounds, '') }} /></div>
              </div>
              <div className="amt num">{value(p.median_minutes, ' min')}<div className="sub"><Bi k="aim.median" /></div></div>
            </div>
          ))}
      </div>
    </>
  );
}

/** Calendar date of an instant in Vietnam time, e.g. 12/12. */
const vnDate = (iso: string): string =>
  new Date(iso).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit' });
/** RT-0701: each API key's credit, what its current cycle has spent, and when it resets. */
function Keys({ keys }: { keys: KeyBudgetView[] }) {
  return (
    <>
      <h3 className="perf-sub"><Bi k="aim.keys" /></h3>
      <div className="card">
        {keys.length === 0
          ? <Empty title={<Bi k="aim.noKeys" />} />
          : keys.map((k) => (
            <div className="dr" key={k.slot}>
              <div className="m">
                <div className="t"><Bi k="aim.key" vars={{ slot: k.slot }} />{k.exhausted ? <> · <Bi k="aim.exhausted" /></> : null}</div>
                <div className="sub">
                  <Bi k="aim.keySub" vars={{ day: usd(k.day_spent_usd), dayMax: usd(k.day_limit_usd), week: usd(k.week_spent_usd), weekMax: usd(k.week_limit_usd), reset: vnDate(k.reset_at), left: k.days_left }} />
                </div>
              </div>
              <div className="amt num">{usd(k.spent_usd)} / {usd(k.cap_usd)}<div className="sub"><Bi k="aim.left" vars={{ v: usd(k.remaining_usd) }} /></div></div>
            </div>
          ))}
      </div>
    </>
  );
}

const TIER: Record<string, Key> = { light: 'aim.t.light', standard: 'aim.t.standard', hard: 'aim.t.hard', critical: 'aim.t.critical' };

/** RT-0670: how each model route did: delivered, passed at the first review round, minutes of cloud work. */
function Routes({ rows }: { rows: RouteStatRow[] }) {
  return (
    <>
      <h3 className="perf-sub"><Bi k="aim.routes" /></h3>
      <div className="card">
        {rows.length === 0
          ? <Empty title={<Bi k="aim.noRoutes" />} />
          : rows.map((r) => (
            <div className="dr" key={`${r.tier}-${r.model}`}>
              <div className="m">
                <div className="t">{TIER[r.tier] ? <Bi k={TIER[r.tier]!} /> : r.tier} · {r.model}</div>
                <div className="sub"><Bi k="aim.routeSub" vars={{ n: r.delivered, first: r.first_round, reviewed: r.reviewed }} /></div>
              </div>
              <div className="amt num">{r.avg_minutes === null ? '—' : `${r.avg_minutes} min`}<div className="sub"><Bi k="aim.avg" /></div></div>
            </div>
          ))}
      </div>
    </>
  );
}

/** What the AI calls cost and how much the prompt cache really saved, for the owner. */
export function AiMetrics() {
  const metrics = useQuery({ queryKey: ['ai-metrics'], queryFn: api.aiMetrics });
  if (metrics.isPending) return <Loading lines={4} />;
  if (metrics.error) return <Failed error={metrics.error} retry={() => void metrics.refetch()} />;
  const { rows, total, days, reviews, effort, routes, keys } = metrics.data;
  return (
    <section className="perf-section">
      <p className="hint"><Bi k="aim.lead" vars={{ days }} /></p>
      {total && (
        <div className="kpis cols-2">
          <div className="kpi static k-in_progress"><span className="n num">{total.calls}</span><span className="t"><Bi k="aim.calls" /></span></div>
          <div className="kpi static k-delivered"><span className="n num">{usd(total.cost_usd)}</span><span className="t"><Bi k="aim.cost" /></span></div>
          <div className="kpi static k-accepted"><span className="n num">{pct(total.hit_ratio)}</span><span className="t"><Bi k="aim.cached" /></span></div>
          <div className="kpi static k-approved"><span className="n num">{pct(total.saving)}</span><span className="t"><Bi k="aim.saving" /></span></div>
        </div>
      )}
      <div className="card">
        {rows.length === 0
          ? <Empty title={<Bi k="aim.noCalls" />} />
          : rows.map((r) => <KindRow key={r.kind} label={KIND[r.kind]} row={r} />)}
      </div>
      {keys && <Keys keys={keys} />}
      <Reviews stats={reviews} />
      {effort && <Effort stats={effort} />}
      {routes && <Routes rows={routes} />}
    </section>
  );
}
