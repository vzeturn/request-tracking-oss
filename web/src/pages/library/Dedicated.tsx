import type { LibraryOverview, LibraryProject } from '../../api';
import { Bi } from '../../i18n/Bi';
import type { Key } from '../../i18n';

/**
 * Overview of an app built for one customer (ADR 0042): no customer list, the customer is the headline, and each
 * deployment (production, staging, a branch's server) gets its own card with link, version and health.
 */

const HEALTH: Record<string, { text: Key; cls: string }> = {
  ok: { text: 'lib.s.ok', cls: 'done' }, degraded: { text: 'lib.s.degraded', cls: 'doing' }, down: { text: 'lib.s.down', cls: '' }, unknown: { text: 'lib.s.unknown', cls: '' },
};

export function DedicatedOverview({ project, overview }: { project: LibraryProject; overview: LibraryOverview }) {
  const health = HEALTH[overview.status] ?? HEALTH.unknown!;
  const deployments = overview.deployments.length > 0 ? overview.deployments : overview.console_url
    ? [{ name: 'Bảng quản trị', url: overview.console_url, environment: overview.environment, version: overview.version, status: overview.status, updated_at: '' }]
    : [];
  return (
    <div className="stack">
      <div className="lib-hero">
        <span className="eyebrow"><Bi k="ded.eyebrow" /></span>
        <h2>{overview.customer_name || project.org_name}</h2>
        <div className="row small">
          <span className={`pill ${health.cls}`}><Bi k={health.text} /></span>
          {overview.version && <span><Bi k="ded.version" /> <span className="num">{overview.version}</span></span>}
          {overview.environment && <span>· {overview.environment}</span>}
        </div>
      </div>
      <section className="stack-s" aria-labelledby="lib-deploys">
        <h3 id="lib-deploys" className="zt-sub"><Bi k="ded.deploys" /></h3>
        {deployments.length === 0 ? <p className="hint"><Bi k="ded.none" /></p> : (
          <div className="lib-deploys">
            {deployments.map((d) => {
              const s = HEALTH[d.status] ?? HEALTH.unknown!;
              return (
                <article className="lib-deploy" key={`${d.name}-${d.url}`}>
                  <div className="spread"><strong>{d.name || d.environment || 'Triển khai'}</strong><span className={`pill ${s.cls}`}><Bi k={s.text} /></span></div>
                  {d.url ? <a href={d.url} target="_blank" rel="noopener noreferrer" className="small">{d.url}</a> : <span className="hint"><Bi k="ded.noUrl" /></span>}
                  <div className="sub small">{[d.environment, d.version && `v${d.version}`, d.updated_at && `updated ${d.updated_at.slice(0, 10)}`].filter(Boolean).join(' · ') || '—'}</div>
                </article>
              );
            })}
          </div>
        )}
      </section>
      {overview.notes && <section className="stack-s"><h3 className="zt-sub"><Bi k="ded.notes" /></h3><p className="pre">{overview.notes}</p></section>}
    </div>
  );
}
