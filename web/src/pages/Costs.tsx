import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, invoiceUrl, type InvoiceRow, type StatementLine } from '../api';
import { useMe } from '../App';
import { Icon } from '../components/Icon';
import '../costs.css';
import { dong } from '@shared';
import { dayTime, Empty, Failed, Loading, monthLabel } from '../components/ui';
import { AccountBarsPanel } from './costs/AccountBars';
import { CostLegend, CostSummary, Reconcile } from './costs/CostSummary';
import { ProjectStatement } from './costs/ProjectStatement';
import { Bi } from '../i18n/Bi';
import { both, t } from '../i18n';

const currentMonth = (): string =>
  new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());

/** Money as the statement prints it ("1.234.567 đ"); a missing figure is a dash. */
const money = (value: number | null | undefined): string => (value === null || value === undefined ? '—' : dong(value));

/** A change against the day's 00:00 baseline: the sign is the point, so it is always shown (RT-0391). */
const delta = (value: number): string => (value > 0 ? `+${money(value)}` : value < 0 ? `−${money(-value)}` : money(0));

function LineRow({ line, forceStruck }: { line: StatementLine; forceStruck?: boolean }) {
  const infra = /Máy chủ|Lưu trữ|Cloudflare|Fly|Hạ tầng/i.test(line.item); // hosting is always paid
  const struck = !infra && (forceStruck || line.charged === false);
  return (
    <div className="dr tight">
      <div className="m"><div className="t">{line.project ? `${line.project} · ` : ''}{line.item}</div>{line.basis && <div className="sub">{line.basis}</div>}</div>
      <div className="amt num">{struck ? <s className="muted">{money(line.amount_vnd)}</s> : money(line.amount_vnd)}</div>
    </div>
  );
}

const SHARED_CLOUD = ['Dùng chung', 'Chưa phân loại', 'Request Tracking'];
const cloudOwner = (line: StatementLine): string => (!line.project || SHARED_CLOUD.includes(line.project) ? 'RT HUB' : line.project);

/** Cloud infrastructure per project: each project shows its own servers, anything shared or unlabelled goes to RT HUB. */
function CloudByProject({ lines }: { lines: StatementLine[] }) {
  const groups = new Map<string, StatementLine[]>();
  for (const line of lines) groups.set(cloudOwner(line), [...(groups.get(cloudOwner(line)) ?? []), line]);
  const charged = (l: StatementLine): number => (l.charged === false ? 0 : l.amount_vnd);
  const rows = [...groups.entries()].map(([name, list]) => ({ name, list, total: list.reduce((t, l) => t + charged(l), 0), all: list.reduce((t, l) => t + l.amount_vnd, 0) }))
    .sort((a, b) => b.all - a.all);
  return (
    <div className="rows">
      {rows.map((g) => (
        <details key={g.name} className="cost-sub">
          <summary className="dr tight">
            <div className="m"><div className="t">{g.name}{g.name === 'RT HUB' && <span className="sub"> <Bi k="cost.sharedSub" /></span>}</div></div>
            <div className="amt num">{money(g.total)}</div>
          </summary>
          {g.list.map((line, i) => <LineRow key={i} line={{ ...line, project: undefined }} />)}
        </details>
      ))}
    </div>
  );
}

function InvoiceCard({ month, invoice, canManage }: { month: string; invoice: InvoiceRow | undefined; canManage: boolean }) {
  const queryClient = useQueryClient();
  const done = () => void queryClient.invalidateQueries({ queryKey: ['invoices'] });
  const issue = useMutation({ mutationFn: (replace: boolean) => api.issueInvoice(month, replace), onSuccess: done });
  const send = useMutation({ mutationFn: () => api.sendInvoice(month), onSuccess: done });
  return (
    <section className="card">
      <div className="card-head">
        <div className="grow">
          <h2><Bi k="cost.invoice" /> {monthLabel(month).toLowerCase()}</h2>
          <p className="hint">
            {invoice
              ? <><Bi k="cost.number" /> {invoice.number} <Bi k="cost.issued" /> {dayTime(invoice.issued_at)} · {invoice.emailed_at ? <Bi k="cost.sentAt" vars={{ at: dayTime(invoice.emailed_at) }} /> : <Bi k="cost.notSent" />}{invoice.email_error && <span className="err"> <Bi k="cost.sendError" /> {invoice.email_error}</span>}</>
              : <Bi k="cost.autoIssue" />}
          </p>
        </div>
        {invoice && <span className="num amt-total">{money(invoice.total_vnd)}</span>}
      </div>
      <div className="card-body cost-actions">
        {invoice && <a className="btn sm" href={invoiceUrl(month)} target="_blank" rel="noopener noreferrer">Xem</a>}
        {invoice && <a className="btn sm" href={invoiceUrl(month, true)}><Bi k="btn.download" /></a>}
        {canManage && !invoice && <button className="btn sm" disabled={issue.isPending} onClick={() => issue.mutate(false)}><Bi k="cost.issue" /></button>}
        {canManage && invoice && <button className="btn sm" disabled={issue.isPending} onClick={() => issue.mutate(true)}><Bi k="cost.reissue" /></button>}
        {canManage && invoice && <button className="btn sm" disabled={send.isPending} onClick={() => send.mutate()}><Bi k="cost.resend" /></button>}
        {(issue.error || send.error) && <span className="err">{String(issue.error ?? send.error)}</span>}
      </div>
    </section>
  );
}

export function Costs() {
  const navigate = useNavigate();
  const me = useMe();
  const params = useParams();
  const [search, setSearch] = useSearchParams();
  // The owner and the agent may narrow the page to one organisation (RT-0425); a partner only ever sees its own.
  const canPickOrg = me.org === null && me.orgs.length > 1;
  const org = canPickOrg ? (search.get('org') ?? '') : '';
  const months = useQuery({ queryKey: ['cost-months', org], queryFn: () => api.costMonths(org || undefined) });
  const invoices = useQuery({ queryKey: ['invoices'], queryFn: api.invoices });
  const month = params.month ?? months.data?.[0] ?? currentMonth();
  const detail = useQuery({ queryKey: ['cost', month, org], queryFn: () => api.costMonth(month, org || undefined), enabled: months.isSuccess });
  const pickOrg = (value: string): void => setSearch(value ? { org: value } : {}, { replace: true });
  if (months.isPending || (detail.isPending && months.isSuccess)) return <div className="page"><Loading lines={6} /></div>;
  if (months.error) return <div className="page"><Failed error={months.error} retry={() => void months.refetch()} /></div>;
  if (detail.error) return <div className="page"><Failed error={detail.error} retry={() => void detail.refetch()} /></div>;
  const data = detail.data!;
  const { model, statement } = data;
  const options = [...new Set([month, ...months.data])].sort().reverse();
  const invoice = invoices.data?.find((row) => row.month === month);
  const canManage = me.user.role === 'owner';
  // Anyone but the owner reads the partner view: item, quantity × unit price and reason, never internal derivations.
  const partner = !canManage;
  const hasCloud = model.cloud.lines.length > 0;
  return (
    <div className="page">
      <header className="page-head spread list-head">
        <div>
          <h1><Bi k="cost.title" /></h1>
          <p>{<Bi k="cost.lead" ai />}</p>
        </div>
        <div className="cost-filters">
          {canPickOrg && (
            <select className="select page-select" value={org} aria-label={both('cost.pickOrg')} onChange={(e) => pickOrg(e.target.value)}>
              <option value="">{t('cost.allOrgs')}</option>
              {me.orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          )}
          <select className="select page-select" value={month} aria-label={both('cost.pickMonth')} onChange={(e) => navigate(`/costs/${e.target.value}${org ? `?org=${encodeURIComponent(org)}` : ''}`)}>
            {options.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
          </select>
        </div>
      </header>

      {canManage && <AccountBarsPanel />}

      <section className="card">
        <div className="card-head pay-head">
          <div className="grow">
            <h2><Bi k="cost.totalPay" /> {monthLabel(month).toLowerCase()}</h2>
            <p className="hint">
              <span className={`pill ${statement ? (data.closed ? 'done' : 'doing') : ''}`}>{statement ? (data.closed ? <Bi k="cost.closed" /> : <Bi k="cost.provisional" />) : <Bi k="cost.noSheet" />}</span>
              {data.closed ? (data.generated_at && <> <Bi k="cost.closedAt" /> {dayTime(data.generated_at)}</>) : <> <Bi k="cost.live" /></>}
            </p>
            {data.since_midnight && <p className="hint"><Bi k="cost.sinceMidnight" /> <b className="num">{delta(data.since_midnight.logged_vnd)}</b> <Bi k="cost.payLower" />
              {data.since_midnight.reference_vnd !== 0 && <> <Bi k="cost.reference" /> <span className="num">{delta(data.since_midnight.reference_vnd)}</span></>}
              {' '}<Bi k="cost.cutAt" vars={{ at: dayTime(data.since_midnight.taken_at) }} /></p>}
            {data.latest_run && <p className="hint">
              <Bi k="cost.aiMeasured" /> <b className="num">{money(data.latest_run.ai_measured_vnd)}</b> <Bi k="cost.inProjects" />
              {' '}<Bi k="cost.eightHour" /> {dayTime(data.latest_run.ran_at)}
              {data.latest_run.trace && <> <Bi k="cost.source" /> {data.latest_run.trace.work_logs} <Bi k="cost.workLogs" /> {data.latest_run.trace.ai_rows} <Bi k="cost.aiRows" />
                {data.latest_run.trace.defaults_used.length > 0 && <><Bi k="cost.defaults" /> {data.latest_run.trace.defaults_used.join(', ')}</>}
                {data.latest_run.trace.note && <> · {data.latest_run.trace.note}</>}</>}
            </p>}
          </div>
          <span className="num pay-total">{model.waived_vnd > 0 && <s className="muted pay-gross">{money(model.gross_vnd)}</s>} {money(model.total_vnd)}</span>
        </div>
        <CostSummary model={model} />
        {statement && (
          <p className="pay-basis">
            <Bi k="cost.rateLabor" /> <span className="num">{money(statement.assumptions?.owner_hourly_vnd)}</span><Bi k="cost.perHour" />
            {statement.assumptions?.owner_hourly_promo_label && statement.assumptions.owner_hourly_standard_vnd
              && statement.assumptions.owner_hourly_standard_vnd !== statement.assumptions.owner_hourly_vnd && (
              <> (<b className="promo">{statement.assumptions.owner_hourly_promo_label}</b><Bi k="cost.standardRate" />{' '}
                <span className="num">{money(statement.assumptions.owner_hourly_standard_vnd)}</span><Bi k="cost.perHourClose" /></>
            )}
            {' · '}<Bi k="cost.design" /> <span className="num">{money(statement.assumptions?.design_hourly_vnd ?? (statement.assumptions?.owner_hourly_vnd ?? 0) * 2)}</span><Bi k="cost.perHour" />
            {statement.usd_vnd ? <> <Bi k="cost.fx" /> <span className="num">{statement.usd_vnd.toLocaleString('vi-VN')}</span> <Bi k="cost.perUsd" /></> : null}<Bi k="cost.struckNote" />
          </p>
        )}
      </section>

      <CostLegend statement={statement} />

      <InvoiceCard month={month} invoice={invoice} canManage={canManage} />

      {!statement && (
        <div className="card"><Empty title={<Bi k="cost.noStatement" />}>
          <p><Bi k="cost.noStatementSub" /></p>
        </Empty></div>
      )}
      <h2 className="cost-h"><Bi k="cost.byProject" /> <span className="hint"><Bi k="cost.openEach" /></span></h2>
      {model.projects.map((project) => <ProjectStatement key={project.name} project={project} partner={partner} usdVnd={statement?.usd_vnd} />)}
      {hasCloud && (
        <details className="card cost-card">
          <summary className="card-head">
            <div className="grow">
              <h2><Bi k="cost.cloud" />{data.cloud_measured_at && <span className="chip"><Icon name="coins" size={14} /><Bi k="cost.hubMeasured" /></span>}</h2>
              {model.cloud.source && <p className="hint">{model.cloud.source}</p>}
            </div>
            <span className="num amt-total">{money(model.cloud.charged_vnd)}</span>
          </summary>
          <CloudByProject lines={model.cloud.lines} />
        </details>
      )}
      {model.services.lines.length > 0 && (
        <details className="card cost-card">
          <summary className="card-head"><div className="grow"><h2><Bi k="cost.services" /></h2></div><span className="num amt-total">{money(model.services.charged_vnd)}</span></summary>
          <div className="rows">{model.services.lines.map((line, i) => <LineRow key={i} line={line} />)}</div>
        </details>
      )}
      <Reconcile model={model} />
    </div>
  );
}
