import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  REQUEST_TYPES, STAGES, STATES, STATE_INFO, STATUSES, progressOf,
  type Actor, type RequestSummary, type Status, type WaitingOn,
} from '@shared';
import { api } from '../api';
import { AiMark } from '../components/AiMark';
import { useMe } from '../App';
import { useLive } from '../live';
import { Icon, PRIORITY_ICON, STATE_ICON, TYPE_ICON, type IconName } from '../components/Icon';
import { Dialog, Empty, Failed, Loading, useProjectHue } from '../components/ui';
import { RequestRow } from './list/RequestRow';
import { SavedViews } from './list/SavedViews';
import { TodayBox } from './list/TodayBox';
import { SearchChips, chipsOf } from './list/SearchChips';
import { useAiSearch } from './list/useAiSearch';
import { useAutoLoad } from './list/useAutoLoad';
import { FilterFields, PLATFORM } from './list/FilterFields';
import { useNarrow } from './list/useNarrow';
import type { ListView } from './list/viewQuery';
import './list/list.css';
import { Bi } from '../i18n/Bi';
import { both, t, tip } from '../i18n';
import type { Key } from '../i18n';

type Kpi = { key: string; label: Key; short: Key; icon: IconName; hint: string; match: (r: RequestSummary) => boolean };
const stateOf = (r: RequestSummary) => progressOf(r.status, r.waiting_on).state;
const actorOf = (r: RequestSummary): Actor => STATE_INFO[stateOf(r)].actor;
// Tiles answer "whose move is it": the middle ones add up to "Chưa xong" (rejected and cancelled sit under no tile).
const KPIS: Kpi[] = [
  { key: 'open', label: 'kpi.open', short: 'kpi.open', icon: 'list', hint: 'Mọi yêu cầu chưa kết thúc', match: (r) => actorOf(r) !== 'none' },
  { key: 'owner', label: 'kpi.owner', short: 'kpi.ownerShort', icon: 'user', hint: 'Đến lượt chủ dự án: duyệt yêu cầu, quyết định hoặc xử lý sự cố', match: (r) => actorOf(r) === 'owner' },
  { key: 'partner', label: 'kpi.partner', short: 'kpi.partnerShort', icon: 'chat', hint: 'Đến lượt bên yêu cầu: bổ sung thông tin, trả lời hoặc nghiệm thu', match: (r) => actorOf(r) === 'partner' },
  { key: 'ai', label: 'kpi.ai', short: 'kpi.aiShort', icon: 'working', hint: 'AI đang thực hiện hoặc sắp bắt đầu', match: (r) => actorOf(r) === 'ai' && stateOf(r) !== 'scheduled' && stateOf(r) !== 'wait_hub' },
  { key: 'hub', label: 'kpi.hub', short: 'kpi.hubShort', icon: 'plug', hint: STATE_INFO.wait_hub.hint, match: (r) => stateOf(r) === 'wait_hub' },
  { key: 'scheduled', label: 'kpi.scheduled', short: 'kpi.scheduledShort', icon: 'calendar', hint: STATE_INFO.scheduled.hint, match: (r) => stateOf(r) === 'scheduled' },
  { key: 'done', label: 'kpi.done', short: 'kpi.done', icon: 'seal', hint: STATE_INFO.done.hint, match: (r) => stateOf(r) === 'done' },
];

/** The server filter of a tile: every (status[:waiting_on]) state its match accepts, or none for "all". */
function statesOf(kpi: string): string | undefined {
  const match = KPIS.find((k) => k.key === kpi)?.match;
  if (!match) return undefined;
  const tokens: string[] = [];
  for (const status of STATUSES) {
    if (status === 'in_progress') {
      for (const waiting of ['', 'owner', 'partner', 'scheduled', 'hub'] as const) if (match({ status, waiting_on: waiting } as RequestSummary)) tokens.push(`${status}:${waiting}`);
    } else if (match({ status, waiting_on: '' } as RequestSummary)) tokens.push(status);
  }
  return tokens.join(',') || 'none';
}

export function RequestList() {
  const me = useMe();
  // The tiles' numbers come from one grouped count; the rows below come in pages (RT-0366 L3).
  const counts = useQuery({ queryKey: ['requests', 'counts'], queryFn: api.requestCounts });
  // New requests and changes show up without a reload (RT-0366).
  useLive();
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects() });
  const hueOf = useProjectHue();
  // RT-0284: ?project=, ?tenant= (a tenant id or "platform") and ?kpi= open the list already filtered.
  const [search, setSearch] = useSearchParams();
  const [kpi, setKpi] = useState(() => {
    const asked = search.get('kpi') ?? '';
    return asked === 'all' || KPIS.some((k) => k.key === asked) ? asked : 'open';
  });
  const [org, setOrg] = useState('');
  const [project, setProject] = useState(() => search.get('project') ?? '');
  const [type, setType] = useState('');
  /** RT-0272: '' every customer, PLATFORM requests for the whole platform, else a tenant id. */
  const [tenant, setTenant] = useState(() => {
    const asked = search.get('tenant') ?? '';
    return asked;
  });
  const [q, setQ] = useState('');
  const [group, setGroup] = useState(true);
  const [collapsed, setCollapsed] = useState<ReadonlySet<Status>>(new Set());
  const [serverQ, setServerQ] = useState('');
  const narrow = useNarrow();
  const [sheet, setSheet] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setServerQ(q.trim()), 250);
    return () => clearTimeout(timer);
  }, [q]);
  // RT-0518 A4: a sentence read by the AI ("Lọc bằng lời") adds to the filters below until it is edited into them or dropped.
  const aiSearch = useAiSearch();
  const { ai } = aiSearch;
  const owner = me.user.role === 'owner';
  const handledAsk = useRef<string | null>(null);
  useEffect(() => {
    const asked = search.get('ask')?.trim();
    if (!asked) { handledAsk.current = null; return; }
    if (handledAsk.current === asked) return;
    handledAsk.current = asked;
    aiSearch.clear();
    setQ(asked); setServerQ(asked);
    if (owner) aiSearch.run(asked);
    const next = new URLSearchParams(search);
    next.delete('ask');
    setSearch(next, { replace: true });
  }, [search, setSearch, owner, aiSearch]);
  const kpiStates = useMemo(() => statesOf(kpi), [kpi]);
  const aiStates = ai?.filter.states?.length ? ai.filter.states.join(',') : undefined;
  const states = aiStates ?? kpiStates;
  const eff = ai
    ? {
      org: ai.filter.org ?? org, project: ai.filter.project ?? project, type: ai.filter.type ?? type, tenant: ai.filter.tenant ?? tenant,
      q: ai.filter.q ?? '', priority: ai.filter.priority, updated_days: ai.filter.updated_days, terms: ai.terms,
    }
    : { org, project, type, tenant, q: serverQ, priority: undefined, updated_days: undefined, terms: undefined };
  const paged = useInfiniteQuery({
    queryKey: ['requests', 'page', { ...eff, states }],
    queryFn: ({ pageParam }) => api.requestsPage({ ...eff, states, cursor: pageParam }),
    // Keep the toolbar (and the open filter sheet) mounted while a changed filter loads.
    placeholderData: keepPreviousData,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  /** "Sửa": the chips the normal filters can hold move to them; the rest (priority, days, synonyms) stay as chips. */
  const editAi = () => {
    if (!ai) return;
    const { project: p, org: o, type: t, tenant: tn, q: text, states: st, ...rest } = ai.filter;
    if (p) setProject(p);
    if (o) setOrg(o);
    if (t) setType(t);
    if (tn) setTenant(tn);
    setQ(text ?? ''); setServerQ((text ?? '').trim());
    const tile = st?.length ? KPIS.find((k) => { const t2 = statesOf(k.key)?.split(',') ?? []; return t2.length === st.length && st.every((x) => t2.includes(x)); }) : undefined;
    if (tile) setKpi(tile.key);
    const left = { ...rest, ...(st?.length && !tile ? { states: st } : {}) };
    if (Object.keys(left).length === 0 && ai.terms.length === 0) aiSearch.clear();
    else aiSearch.setAi({ ...ai, filter: left });
  };
  const dropAi = () => { aiSearch.clear(); setQ(ai?.text ?? q); setServerQ((ai?.text ?? q).trim()); };
  const current: ListView = { kpi, org, project, type, tenant, q, group };
  const openView = (view: ListView) => {
    const next = new URLSearchParams();
    for (const [key, value] of [['kpi', view.kpi], ['project', view.project], ['tenant', view.tenant === PLATFORM ? 'platform' : view.tenant]] as const) if (value) next.set(key, value);
    setSearch(next, { replace: true });
    setKpi(view.kpi); setOrg(view.org); setProject(view.project); setType(view.type); setTenant(view.tenant); setQ(view.q); setServerQ(view.q.trim()); setGroup(view.group);
  };
  // Only the owner and the agent see more than one organisation; a partner's list is already scoped server-side.
  const manyOrgs = me.orgs.length > 1;
  // On a phone the filters live in a bottom sheet behind one "Bộ lọc (n)" button; n counts the ones that differ from the default.
  const activeFilters = [kpi === 'all', !!org, !!project, !!tenant, !!type, !group].filter(Boolean).length;
  const resetFilters = () => { setKpi('open'); setOrg(''); setProject(''); setTenant(''); setType(''); setGroup(true); };
  const orgProjects = (projects.data ?? []).filter((p) => !org || p.org === org);

  const loaded = useMemo(() => (paged.data?.pages ?? []).flatMap((page) => page.items), [paged.data]);
  // Every filter is answered by the server per page; the tile match only narrows the same rows again (it never drains pages).
  const rows = useMemo(() => {
    const match = KPIS.find((k) => k.key === kpi)?.match ?? (() => true);
    return loaded.filter(aiStates ? () => true : match);
  }, [loaded, kpi, aiStates]);
  const tileCount = (match: Kpi['match']) => (counts.data ?? []).reduce((sum, c) => (match({ status: c.status, waiting_on: c.waiting_on as WaitingOn | '' } as RequestSummary) ? sum + c.n : sum), 0);
  const total = (counts.data ?? []).reduce((sum, c) => sum + c.n, 0);
  const groups = useMemo(() => STATUSES.map((status) => ({ status, rows: rows.filter((r) => r.status === status) })).filter((g) => g.rows.length > 0), [rows]);
  const toggle = (status: Status) => setCollapsed((prev) => {
    const next = new Set(prev);
    if (!next.delete(status)) next.add(status);
    return next;
  });
  const lastGroup = groups[groups.length - 1];
  // The marker that loads more only counts while the end of the list is on screen (not folded away) and the last load showed rows.
  const endShown = !group || (!!lastGroup && !collapsed.has(lastGroup.status));
  const shownAtLoad = useRef(-1);
  const filterKey = JSON.stringify({ org, project, type, serverQ, tenant, states });
  useEffect(() => { shownAtLoad.current = -1; }, [filterKey]);
  const loadMore = useAutoLoad(!!paged.hasNextPage && !paged.isFetchingNextPage && endShown, () => {
    if (shownAtLoad.current === rows.length) return;
    shownAtLoad.current = rows.length;
    void paged.fetchNextPage();
  });
  // RT-0272: the project's customers (same source as the new-request form) plus any seen on its requests,
  // so the filter is there even before the first request names a customer.
  const projectTenants = useQuery({
    queryKey: ['project-tenants', project], queryFn: () => api.projectTenants(project), enabled: !!project, staleTime: 300_000,
  });
  const tenantOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const t of projectTenants.data?.tenants ?? []) seen.set(t.tenant_id, t.name || t.tenant_id);
    for (const r of loaded) if (r.project_id === project && r.tenant_id && !seen.has(r.tenant_id)) seen.set(r.tenant_id, r.tenant_name || r.tenant_id);
    return [...seen].sort((a, b) => a[1].localeCompare(b[1], 'vi'));
  }, [loaded, project, projectTenants.data]);
  const fields = (
    <FilterFields
      kpi={kpi} org={org} project={project} tenant={tenant} type={type} group={group}
      setKpi={setKpi} setOrg={setOrg} setProject={setProject} setTenant={setTenant} setType={setType} setGroup={setGroup}
      orgs={me.orgs} projects={orgProjects} tenantOptions={tenantOptions}
    />
  );

  return (
    <div className="page">
      <div className="spread page-head list-head">
        <h1 data-tip={`Mọi yêu cầu cho ${me.org ? `các dự án của ${me.org.name}` : 'các dự án'}, cùng tiến độ xử lý`}><Bi k="list.title" /></h1>
        {me.user.role !== 'viewer' && (
          <div className="page-cta head-actions">
            <Link className="btn ghost" to="/documents"><Bi k="list.fromDocs" /></Link>
            <Link className="btn ghost" to="/voice"><Bi k="list.byVoice" /></Link>
            <Link className="btn primary" to="/chat"><Bi k="list.new" /></Link>
          </div>
        )}
      </div>

      {/* RT-0518 A2: the owner's "Hôm nay" box, above the tiles. */}
      {me.user.role === 'owner' && <TodayBox />}

      <div className="kpis" role="tablist" aria-label={both('list.tiles')}>
        {KPIS.map((k) => (
          <button key={k.key} type="button" role="tab" aria-selected={kpi === k.key} className={`kpi k-${k.key}${kpi === k.key ? ' on' : ''}`} onClick={() => setKpi(kpi === k.key ? 'open' : k.key)} data-tip={k.hint}>
            <Icon name={k.icon} size={16} className="k-icon" />
            <span className="n num">{tileCount(k.match)}</span>
            <span className="t" aria-label={both(k.label)}><span className="t-full"><Bi k={k.label} ai /></span><span className="t-short" aria-hidden="true"><Bi k={k.short} ai /></span></span>
          </button>
        ))}
      </div>

      {counts.isPending || paged.isPending ? <Loading lines={6} /> : counts.error || paged.error ? <Failed error={(counts.error ?? paged.error)!} retry={() => { void counts.refetch(); void paged.refetch(); }} /> : (
        <div className="card">
          <div className="toolbar">
            <input className="input" type="search" placeholder={t(narrow ? 'list.searchPhShort' : 'list.searchPh')} value={q} aria-label={both('list.search')} data-tip={tip('list.searchPh')} data-testid="list-search"
              onChange={(e) => { setQ(e.target.value); if (ai || aiSearch.note) aiSearch.clear(); }}
              onKeyDown={(e) => { if (e.key === 'Enter' && owner && q.trim().split(/\s+/).length > 1 && !aiSearch.pending) aiSearch.run(q.trim()); }} />
            {owner && (
              <button type="button" className="btn sm ask-btn" disabled={q.trim().length < 3 || aiSearch.pending} onClick={() => aiSearch.run(q.trim())}>
                <Icon name="sparkle" size={14} />{aiSearch.pending ? <Bi k="list.reading" /> : <Bi k="list.askAi" />}
              </button>
            )}
            {narrow ? (
              <div className="toolbar-filters is-sheet">
                <button type="button" className="btn filter-btn" aria-haspopup="dialog" onClick={() => setSheet(true)}>
                  <Icon name="filter" size={16} /><Bi k="list.filters" />{activeFilters > 0 ? ` (${activeFilters})` : ''}
                </button>
              </div>
            ) : (
              <>
                <div className="toolbar-filters">
                  {fields}
                </div>
                <SavedViews current={current} onOpen={openView} />
              </>
            )}
            <span className="muted small toolbar-count">{rows.length}{paged.hasNextPage ? '+' : ''} <Bi k="list.countUnit" /></span>
          </div>
          {ai && <SearchChips ai={ai} chips={chipsOf(ai, orgProjects.length ? orgProjects : projects.data ?? [], me.orgs, aiSearch.setAi)} onEdit={editAi} onDrop={dropAi} />}
          {!ai && aiSearch.note && <p className="muted small search-note" role="status" data-testid="search-note">{aiSearch.note}</p>}
          {narrow && sheet && (
            <Dialog
              title={<Bi k="list.filters" />}
              onClose={() => setSheet(false)}
              footer={<><button type="button" className="btn" onClick={resetFilters} disabled={activeFilters === 0}><Bi k="list.reset" /></button><button type="button" className="btn primary" onClick={() => setSheet(false)}><Bi k="list.done" /></button></>}
            >
              <div className="filter-sheet">
                {fields}
                <SavedViews current={current} onOpen={openView} />
              </div>
            </Dialog>
          )}
          {rows.length === 0 ? (
            <Empty title={<Bi k={total === 0 ? 'list.emptyAll' : 'list.emptyMatch'} />}>
              <p><Bi k={total === 0 ? 'list.emptyAllText' : 'list.emptyMatchText'} /></p>
            </Empty>
          ) : (
            <div className={`rows${paged.isPlaceholderData ? ' is-stale' : ''}`} aria-busy={paged.isPlaceholderData}>
              <div className="rq head">
                <span><Bi k="col.code" /></span><span><Bi k="col.request" /></span><span className="hide-m"><Bi k="col.priority" /></span><span><Bi k="col.state" /></span>
                <span className="hide-m"><Bi k="col.tasks" /></span><span className="hide-m"><Bi k="col.updated" /></span>
              </div>
              {group ? groups.map((g) => (
                <section key={g.status} id={`rq-group-${g.status}`} className="rq-group">
                  <button type="button" className="rq-group-head" aria-controls={`rq-group-${g.status}`} aria-expanded={!collapsed.has(g.status)} onClick={() => toggle(g.status)}>
                    <Icon name={collapsed.has(g.status) ? 'chevronRight' : 'chevronDown'} size={16} />
                    <b><Bi k={`status.${g.status}`} /></b>
                    <span className="num muted">{g.rows.length}{paged.hasNextPage ? '+' : ''}</span>
                  </button>
                  {!collapsed.has(g.status) && g.rows.map((r) => <RequestRow key={r.id} r={r} hue={hueOf(r.project_id)} showOrg={manyOrgs && !org} />)}
                </section>
              )) : rows.map((r) => <RequestRow key={r.id} r={r} hue={hueOf(r.project_id)} showOrg={manyOrgs && !org} />)}
            </div>
          )}
          {paged.hasNextPage && (
            <div className="load-more" ref={loadMore}>
              <button type="button" className="btn" onClick={() => void paged.fetchNextPage()} disabled={paged.isFetchingNextPage}>
                {paged.isFetchingNextPage ? <Bi k="list.loading" /> : <Bi k="list.loadMore" />}
              </button>
            </div>
          )}
          <Legend />
        </div>
      )}
    </div>
  );
}

/** Every icon the list uses, with its meaning, folded away until someone wants it. */
function Legend() {
  return (
    <details className="legend">
      <summary><Icon name="info" size={16} /><Bi k="legend.title" /></summary>
      <p className="legend-lead"><Bi k="legend.lead" /> <b className="by-owner"><Bi k="legend.owner" /></b>, <b className="by-partner"><Bi k="legend.partner" /></b>, <b className="by-ai"><AiMark /></b>.</p>
      <div className="legend-grid">
        {STAGES.map((stage, i) => (
          <section key={stage}>
            <h4>{i + 1}. <Bi k={`stage.${stage}`} /></h4>
            <ul>{STATES.filter((s) => STATE_INFO[s].stage === stage).map((s) => (
              <li key={s} className={`by-${STATE_INFO[s].actor} st-${s}`}><Icon name={STATE_ICON[s]} size={16} /><b><Bi k={`state.${s}`} /></b><span>{STATE_INFO[s].hint}</span></li>
            ))}</ul>
          </section>
        ))}
        <section><h4><Bi k="legend.types" /></h4><ul>{REQUEST_TYPES.map((t) => <li key={t}><Icon name={TYPE_ICON[t]} size={16} /><b><Bi k={`type.${t}`} /></b></li>)}</ul></section>
        <section><h4><Bi k="legend.prio" /></h4><ul>{(['urgent', 'high', 'normal', 'low'] as const).map((p) => <li key={p} className={`prio ${p}`}><Icon name={PRIORITY_ICON[p]} size={16} /><b><Bi k={`prio.${p}`} /></b></li>)}</ul>
          <h4><Bi k="legend.tasks" /></h4><ul><li><svg className="ring" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="10" cy="10" r="8" /><circle cx="10" cy="10" r="8" pathLength={100} strokeDasharray="60 100" /></svg><span><Bi k="legend.ring" /></span></li></ul></section>
      </div>
    </details>
  );
}
