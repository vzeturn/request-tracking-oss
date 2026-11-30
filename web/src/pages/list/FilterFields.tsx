import { REQUEST_TYPES, TYPE_LABELS } from '@shared';
import { Bi } from '../../i18n/Bi';
import { both, t, tip } from '../../i18n';

export const PLATFORM = 'platform';

export interface FilterState { kpi: string; org: string; project: string; tenant: string; type: string; group: boolean }
export interface FilterSetters {
  setKpi: (v: string) => void; setOrg: (v: string) => void; setProject: (v: string) => void;
  setTenant: (v: string) => void; setType: (v: string) => void; setGroup: (v: boolean) => void;
}
interface Props extends FilterState, FilterSetters {
  orgs: ReadonlyArray<{ id: string; name: string }>;
  projects: ReadonlyArray<{ id: string; name: string }>;
  tenantOptions: ReadonlyArray<readonly [string, string]>;
}

/** The list's filter controls; the desktop toolbar and the phone sheet render this same set. */
export function FilterFields(p: Props) {
  return (
    <>
      <select className="select" value={p.kpi === 'all' ? 'all' : 'open'} onChange={(e) => p.setKpi(e.target.value)} aria-label={both('filter.scope')} data-tip={tip('filter.scope')}>
        <option value="open">{t('filter.open')}</option>
        <option value="all">{t('filter.all')}</option>
      </select>
      {p.orgs.length > 1 && (
        <select className="select" value={p.org} onChange={(e) => { p.setOrg(e.target.value); p.setProject(''); }} aria-label={both('filter.org')} data-tip={tip('filter.org')}>
          <option value="">{t('filter.allOrgs')}</option>
          {p.orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
      )}
      <select className="select" value={p.project} onChange={(e) => { p.setProject(e.target.value); p.setTenant(''); }} aria-label={both('filter.project')} data-tip={tip('filter.project')}>
        <option value="">{t('filter.allProjects')}</option>
        {p.projects.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
      </select>
      {p.project && (
        <select className="select" value={p.tenant} onChange={(e) => p.setTenant(e.target.value)} aria-label={both('filter.tenant')} data-tip={tip('filter.tenant')}>
          <option value="">{t('filter.allTenants')}</option>
          <option value={PLATFORM}>{t('filter.platform')}</option>
          {p.tenantOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      )}
      <select className="select" value={p.type} onChange={(e) => p.setType(e.target.value)} aria-label={both('filter.type')} data-tip={tip('filter.type')}>
        <option value="">{t('filter.allTypes')}</option>
        {REQUEST_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}
      </select>
      <label className="check group-toggle"><input type="checkbox" checked={p.group} onChange={(e) => p.setGroup(e.target.checked)} /> <Bi k="filter.group" /></label>
    </>
  );
}
