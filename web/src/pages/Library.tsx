import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api, type LibraryIndex, type LibraryProject, type LibraryTenant } from '../api';
import { Empty, Failed, Loading, dayTime } from '../components/ui';
import { AccountList } from './library/Accounts';
import { PeopleCard } from './library/People';
import { AgentDialog } from './library/Agent';
import { ActionDialog, ACTION_TEXT, type ActionTarget } from './library/ActionDialog';
import { DedicatedOverview } from './library/Dedicated';
import { OnboardingDrafts, OnboardingWizard } from './library/Onboarding';
import type { AccountAction } from '../api';
import './library/library.css';
import { Bi } from '../i18n/Bi';
import { both, t, type Key } from '../i18n';

/** Thư viện dự án (ADR 0039): consoles, tenants and admin accounts of the viewer's projects, read live from each project. */

const STATUS: Record<string, { text: Key; cls: string }> = {
  ok: { text: 'lib.s.ok', cls: 'done' }, degraded: { text: 'lib.s.degraded', cls: 'doing' }, down: { text: 'lib.s.down', cls: '' }, unknown: { text: 'lib.s.unknown', cls: '' },
};
const RESULT: Record<string, Key> = { ok: 'lib.r.ok', pending: 'lib.r.pending', failed: 'lib.r.failed', unsupported: 'lib.r.unsupported' };

export function Library() {
  const { project } = useParams();
  const index = useQuery({ queryKey: ['library'], queryFn: api.library });
  if (index.isPending) return <div className="page lib-page"><Loading /></div>;
  if (index.error) return <div className="page lib-page"><Failed error={index.error} retry={() => void index.refetch()} /></div>;
  const current = project ? index.data.projects.find((p) => p.id === project) : undefined;
  if (project && !current) return <div className="page lib-page"><Empty title={<Bi k="lib.notFound" />}><Link to="/library"><Bi k="lib.backToLibrary" /></Link></Empty></div>;
  return current ? <ProjectView project={current} index={index.data} /> : <LibraryIndexPage index={index.data} />;
}

function LibraryIndexPage({ index }: { index: LibraryIndex }) {
  return (
    <div className="page lib-page">
      <header className="page-head list-head">
        <h1><Bi k="nav.library" /></h1>
        <p><Bi k={index.owner ? 'lib.leadAll' : 'lib.leadOrg'} /></p>
      </header>
      {index.projects.length === 0 ? <Empty title={<Bi k="lib.noProjects" />} /> : (
        <div className="grid-3 lib-cards">
          {index.projects.map((p) => (
            <Link key={p.id} to={`/library/${encodeURIComponent(p.id)}`} className="card lib-card">
              <div className="card-body stack-s">
                <h2>{p.name}</h2>
                <div className="sub small">{p.org_name}</div>
                {p.description && <p className="small lib-desc">{p.description}</p>}
                <div className="row">
                  <span className="chip lib-kind">{p.kind === 'dedicated' ? <Bi k="lib.dedicated" /> : 'SaaS'}</span>
                  <span className={`pill ${p.channel ? 'done' : ''}`}><Bi k={p.channel ? 'lib.handedOver' : 'lib.notHandedOver'} /></span>
                  {p.can_act && <span className="chip"><Bi k="lib.canAct" /></span>}
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}
      {index.org_admin && <PeopleCard owner={index.owner} />}
      {index.org_admin && <AuditCard title={index.owner ? 'lib.auditAll' : 'lib.auditOrg'} />}
    </div>
  );
}

type Tab = 'overview' | 'platform' | 'tenants';
const SAAS_TABS: Array<{ id: Tab; label: Key }> = [
  { id: 'overview', label: 'lib.tOverview' }, { id: 'platform', label: 'lib.tPlatform' }, { id: 'tenants', label: 'lib.tTenants' },
];
/** An app of one customer has no customer list: its admin accounts are the app's own. */
const DEDICATED_TABS: Array<{ id: Tab; label: Key }> = [{ id: 'overview', label: 'lib.tOverview' }, { id: 'platform', label: 'lib.tAdmins' }];

function ProjectView({ project, index }: { project: LibraryProject; index: LibraryIndex }) {
  const [params, setParams] = useSearchParams();
  const TABS = project.kind === 'dedicated' ? DEDICATED_TABS : SAAS_TABS;
  const tab = (TABS.some((t) => t.id === params.get('tab')) ? params.get('tab') : 'overview') as Tab;
  const [action, setAction] = useState<ActionTarget | null>(null);
  const select = (id: Tab) => setParams(id === 'overview' ? {} : { tab: id }, { replace: true });
  return (
    <div className="page lib-page">
      <header className="page-head list-head">
        <p className="small"><Link to="/library"><Bi k="nav.library" /></Link> / {project.org_name}</p>
        <h1>{project.name}</h1>
        {project.description && <p>{project.description}</p>}
        <p className="small"><span className="chip lib-kind"><Bi k={project.kind === 'dedicated' ? 'lib.kindDedicated' : 'lib.kindSaas'} /></span></p>
      </header>
      {!project.channel ? (
        <div className="banner info"><h3><Bi k="lib.noChannel" /></h3><p><Bi k="lib.noChannelBody" /></p></div>
      ) : (
        <>
          <div className="dtabs-bar" role="tablist" aria-label={both('lib.parts')}>
            {TABS.map((t) => (
              <button
                key={t.id} type="button" role="tab" id={`lib-tab-${t.id}`} aria-controls="lib-panel" aria-selected={tab === t.id}
                tabIndex={tab === t.id ? 0 : -1} className="dtab" onClick={() => select(t.id)}
                onKeyDown={(e) => {
                  const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
                  if (!step) return;
                  const next = TABS[(TABS.findIndex((x) => x.id === tab) + step + TABS.length) % TABS.length]!;
                  select(next.id);
                  document.getElementById(`lib-tab-${next.id}`)?.focus();
                }}
              ><Bi k={t.label} /></button>
            ))}
          </div>
          <section id="lib-panel" role="tabpanel" aria-labelledby={`lib-tab-${tab}`} className="card">
            <div className="card-body stack">
              {tab === 'overview' && <Overview project={project} />}
              {tab === 'platform' && (
                <>
                  <div className="banner info">
                    <h3><Bi k="lib.zt" /></h3>
                    <p><Bi k="lib.ztBody" />{index.org_admin ? <> <Bi k="lib.ztAdmin" /></> : null}</p>
                  </div>
                  <AccountList project={project} scope="platform" act={setAction} zeroTrust />
                </>
              )}
              {tab === 'tenants' && <Tenants project={project} act={setAction} />}
            </div>
          </section>
        </>
      )}
      {index.org_admin && tab === 'platform' && <PeopleCard owner={index.owner} />}
      {index.org_admin && <AuditCard title="lib.auditProject" project={project.id} />}
      {action && <ActionDialog target={action} close={() => setAction(null)} />}
    </div>
  );
}

function Overview({ project }: { project: LibraryProject }) {
  const overview = useQuery({ queryKey: ['library-overview', project.id], queryFn: () => api.libraryOverview(project.id), enabled: project.tools.overview, retry: false });
  if (!project.tools.overview) return <p className="hint"><Bi k="lib.noOverview" /></p>;
  if (overview.isPending) return <Loading lines={3} />;
  if (overview.error) return <Failed error={overview.error} retry={() => void overview.refetch()} />;
  const o = overview.data;
  if (project.kind === 'dedicated') return <DedicatedOverview project={project} overview={o} />;
  const status = STATUS[o.status] ?? { text: 'lib.s.unknown' as Key, cls: '' };
  return (
    <dl className="kv">
      <dt><Bi k="lib.status" /></dt><dd><span className={`pill ${status.cls}`}><Bi k={status.text} /></span></dd>
      <dt><Bi k="lib.console" /></dt><dd>{o.console_url ? <a href={o.console_url} target="_blank" rel="noopener noreferrer">{o.console_url}</a> : '—'}</dd>
      <dt><Bi k="lib.env" /></dt><dd>{o.environment || '—'}</dd>
      <dt><Bi k="lib.version" /></dt><dd className="num">{o.version || '—'}</dd>
      <dt><Bi k="lib.tenantCount" /></dt><dd className="num">{o.tenants_count ?? '—'}</dd>
      {o.notes && <><dt><Bi k="lib.notes" /></dt><dd className="pre">{o.notes}</dd></>}
    </dl>
  );
}

function Tenants({ project, act }: { project: LibraryProject; act: (target: ActionTarget) => void }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<LibraryTenant | null>(null);
  const [agent, setAgent] = useState<LibraryTenant | null>(null);
  const [wizard, setWizard] = useState<{ draft?: string } | null>(null);
  const canOnboard = project.can_act && project.tools.onboarding_schema && project.tools.onboarding_step;
  const tenants = useQuery({
    queryKey: ['library-tenants', project.id, search], queryFn: () => api.libraryTenants(project.id, search), enabled: project.tools.tenants, retry: false,
  });
  if (wizard) return <OnboardingWizard project={project} draftId={wizard.draft} close={() => setWizard(null)} />;
  if (!project.tools.tenants) return <p className="hint"><Bi k="lib.noTenantsTool" /></p>;
  if (open) {
    return (
      <div className="stack">
        <div className="spread">
          <h2>{open.name || open.tenant_id}</h2>
          <button type="button" className="btn ghost sm" onClick={() => setOpen(null)}><Bi k="lib.backToTenants" /></button>
        </div>
        <AccountList project={project} scope="tenant" tenantId={open.tenant_id} tenantName={open.name} act={act} />
      </div>
    );
  }
  return (
    <div className="stack-s">
      <OnboardingBar project={project} canOnboard={canOnboard} start={() => setWizard({})} />
      {canOnboard && project.tools.onboarding_state && <OnboardingDrafts project={project} open={(id) => setWizard({ draft: id })} />}
      <form className="row" role="search" onSubmit={(e) => { e.preventDefault(); setSearch(query.trim()); }}>
        <input aria-label={both('lib.find')} className="input lib-search" placeholder={t('lib.findPh')} value={query} onChange={(e) => setQuery(e.target.value)} />
        <button type="submit" className="btn sm"><Bi k="lib.search" /></button>
      </form>
      {tenants.isPending ? <Loading lines={3} /> : tenants.error ? <Failed error={tenants.error} retry={() => void tenants.refetch()} /> :
        tenants.data.tenants.length === 0 ? <Empty title={<Bi k="lib.noTenants" />} /> : (
          <div className="rows">
            {tenants.data.tenants.map((t) => (
              <div className="dr" key={t.tenant_id}>
                <div className="m">
                  <div className="t">{t.name || t.tenant_id}</div>
                  <div className="sub"><span className="num">{t.tenant_id}</span>{t.hosts.length ? ` · ${t.hosts.join(', ')}` : ''}{t.plan ? ` · ${t.plan}` : ''}</div>
                </div>
                <div className="act">
                  {t.status && <span className={`pill ${t.status === 'active' ? 'done' : ''}`}>{t.status}</span>}
                  {(t.agent_install_url || t.agent_install_command) && (
                    <button type="button" className="btn ghost sm" onClick={() => setAgent(t)} aria-label={both('lib.agentFor', { name: t.name || t.tenant_id })}><Bi k="lib.agent" /></button>
                  )}
                  <button type="button" className="btn ghost sm" onClick={() => setOpen(t)} aria-label={both('lib.accountsOf', { name: t.name || t.tenant_id })}><Bi k="lib.accounts" /></button>
                </div>
              </div>
            ))}
          </div>
        )}
      {tenants.data?.next_cursor && <p className="hint"><Bi k="lib.more" /></p>}
      {tenants.data && tenants.data.tenants.length > 0 && !tenants.data.tenants.some((t) => t.agent_install_url || t.agent_install_command) && (
        <p className="hint"><Bi k="lib.noAgent" /></p>
      )}
      {agent && <AgentDialog tenant={agent} close={() => setAgent(null)} />}
    </div>
  );
}

function OnboardingBar({ project, canOnboard, start }: { project: LibraryProject; canOnboard: boolean; start: () => void }) {
  if (canOnboard) {
    return (
      <div className="spread zt-head">
        <p className="hint"><Bi k="lib.onbLead" /></p>
        <button type="button" className="btn primary sm" onClick={start}><Bi k="lib.onbStart" /></button>
      </div>
    );
  }
  if (project.can_act) return <p className="hint"><Bi k="lib.noOnb" /></p>;
  return null;
}

const ONBOARDING_TEXT: Record<string, Key> = {
  onboarding_save: 'lib.a.save', onboarding_finish: 'lib.a.finish', onboarding_cancel: 'lib.a.cancel',
};

function auditWhat(action: string, scope: string, tenantId: string): ReactNode {
  if (action === 'revoke_sessions') return <Bi k="lib.a.revoke" />;
  const onboarding = ONBOARDING_TEXT[action];
  if (onboarding) return <><Bi k={onboarding} /> · <Bi k="lib.a.draft" vars={{ id: tenantId }} /></>;
  const label = ACTION_TEXT[action as AccountAction]?.label;
  return <>{label ? <Bi k={label} /> : action} · {scope === 'platform' ? <Bi k="lib.a.platform" /> : <Bi k="lib.a.tenant" vars={{ id: tenantId }} />}</>;
}

function AuditCard({ title, project = '' }: { title: Key; project?: string }) {
  const audit = useQuery({ queryKey: ['library', 'audit', project], queryFn: () => api.libraryAudit(project) });
  return (
    <section className="card">
      <div className="card-head"><h2><Bi k={title} /></h2></div>
      {audit.isPending ? <div className="card-body"><Loading lines={2} /></div> : audit.error ? <div className="card-body"><Failed error={audit.error} retry={() => void audit.refetch()} /></div> :
        audit.data.length === 0 ? <div className="card-body"><p className="hint"><Bi k="lib.noAudit" /></p></div> : (
          <div className="rows">
            {audit.data.map((row) => (
              <div className="dr" key={row.id}>
                <div className="m">
                  <div className="t">{auditWhat(row.action, row.scope, row.tenant_id)}{row.account_id ? ` · ${row.account_id}` : ''}</div>
                  <div className="sub">{row.actor} · {row.project_id} · <span className="num">{dayTime(row.created_at)}</span> · {row.reason}</div>
                </div>
                <div className="act">
                  <span className={`pill ${row.result === 'ok' ? 'done' : ''}`}>{RESULT[row.result] ? <Bi k={RESULT[row.result]!} /> : row.result}{row.error_code && row.result !== 'unsupported' ? ` · ${row.error_code}` : ''}</span>
                </div>
              </div>
            ))}
          </div>
        )}
    </section>
  );
}
