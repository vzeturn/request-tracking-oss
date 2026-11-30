import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, type EvidenceBundle } from '../../api';
import { Icon } from '../../components/Icon';
import { dayTime, errorText } from '../../components/ui';
import { fromBase64, sha256Hex, verifyInBrowser, type BrowserCheck } from './verify';
import '../../evidence.css';
import { Bi } from '../../i18n/Bi';
import { both, DICT, type Key } from '../../i18n';

type Dict = Record<string, unknown>;
const obj = (value: unknown): Dict => (value && typeof value === 'object' ? (value as Dict) : {});
const str = (value: unknown): string => (typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value));

interface Checks { browser: BrowserCheck; digest: boolean }

async function runChecks(bundle: EvidenceBundle): Promise<Checks> {
  const digest = (await sha256Hex(fromBase64(bundle.envelope.payload))) === bundle.digest;
  const browser = bundle.public_key ? await verifyInBrowser(bundle.envelope, bundle.public_key) : 'fail';
  return { browser, digest };
}

const BROWSER_TEXT: Record<BrowserCheck, Key> = {
  pass: 'ev.browserPass',
  fail: 'ev.browserFail',
  unsupported: 'ev.browserUnsupported',
};

function Verdict({ bundle, checks }: { bundle: EvidenceBundle; checks: Checks | undefined }) {
  const ok = bundle.verified && checks !== undefined && checks.digest && checks.browser !== 'fail';
  const pending = checks === undefined;
  const tone = pending ? 'pending' : ok ? 'ok' : 'bad';
  return (
    <section className={`ev-verdict ${tone}`} aria-live="polite">
      <Icon name={pending ? 'hourglass' : ok ? 'seal' : 'rejected'} size={28} />
      <div>
        <h2><Bi k={pending ? 'ev.checking' : ok ? 'ev.valid' : 'ev.invalid'} /></h2>
        <ul>
          <li><Bi k={bundle.verified ? 'ev.serverPass' : 'ev.serverFail'} /></li>
          {checks && <li><Bi k={BROWSER_TEXT[checks.browser]} /></li>}
          {checks && <li><Bi k={checks.digest ? 'ev.digestOk' : 'ev.digestBad'} /></li>}
          <li><Bi k="ev.key" /> <code>{bundle.key_id}</code> · <a href="/.well-known/rt-evidence-keys.json"><Bi k="ev.publicKey" /></a></li>
        </ul>
      </div>
    </section>
  );
}

function Row({ label, n, children }: { label: Key | string; n?: number; children: ReactNode }) {
  return <div className="ev-row"><dt>{label in DICT ? <Bi k={label as Key} vars={{ n: n ?? 0 }} /> : label}</dt><dd>{children}</dd></div>;
}

function Tests({ value }: { value: unknown }) {
  const t = obj(value);
  if (!t.command) return <>—</>;
  return <><code>{str(t.command)}</code> · <Bi k="ev.tests" vars={{ passed: str(t.passed), failed: str(t.failed) }} /></>;
}

function DeployFacts({ predicate }: { predicate: Dict }) {
  const build = obj(predicate.buildDefinition);
  const params = obj(build.externalParameters);
  const run = obj(predicate.runDetails);
  const meta = obj(run.metadata);
  const byproducts = Array.isArray(run.byproducts) ? run.byproducts.map(obj) : [];
  const tests = byproducts.find((b) => b.name === 'tests')?.annotations;
  const audit = obj(byproducts.find((b) => b.name === 'pnpm-audit')?.annotations);
  const deps = Array.isArray(build.resolvedDependencies) ? build.resolvedDependencies.map(obj) : [];
  return (
    <dl className="ev-facts">
      <Row label="ev.buildCmd">{<code>{str(params.command)}</code>}{params.dirty === true && <span className="ev-warn"> <Bi k="ev.dirty" /></span>}</Row>
      <Row label="ev.worker">{<code>{str(meta.invocationId)}</code>}</Row>
      <Row label="ev.time">{dayTime(str(meta.startedOn))} → {dayTime(str(meta.finishedOn))}</Row>
      <Row label="ev.testsRow"><Tests value={tests} /></Row>
      {audit.high !== undefined && <Row label="pnpm audit">{str(audit.critical)} critical · {str(audit.high)} high · {str(audit.moderate)} moderate · {str(audit.low)} low</Row>}
      <Row label="ev.inputs">
        <ul className="ev-list">{deps.map((d, i) => <li key={i}><span>{str(d.name ?? d.uri)}</span><code>{Object.values(obj(d.digest)).map(str).join(' ')}</code></li>)}</ul>
      </Row>
    </dl>
  );
}

function DeliveryFacts({ predicate }: { predicate: Dict }) {
  const shipped = obj(predicate.shipped);
  const deploy = predicate.deploy ? obj(predicate.deploy) : null;
  const files = Array.isArray(predicate.files) ? predicate.files.map(obj) : [];
  const trace = Array.isArray(predicate.trace) ? predicate.trace.map(obj) : [];
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(str) : []);
  const refs = [...list(shipped.commits), ...list(shipped.pull_requests)];
  return (
    <dl className="ev-facts">
      <Row label="ev.solution"><p className="ev-text">{str(predicate.solution)}</p></Row>
      <Row label="ev.result"><p className="ev-text">{str(predicate.result)}</p></Row>
      {str(predicate.verification) && <Row label="ev.verified"><p className="ev-text">{str(predicate.verification)}</p></Row>}
      <Row label="ev.testsRow"><Tests value={predicate.tests} /></Row>
      <Row label="ev.shipped">
        {refs.length === 0 ? '—' : <ul className="ev-list">{refs.map((r) => <li key={r}>{r.startsWith('https://') ? <a href={r} rel="noreferrer" target="_blank">{r.replace('https://github.com/', '')}</a> : <code>{r}</code>}</li>)}</ul>}
      </Row>
      <Row label="ev.lastDeploy">{deploy ? <Link to={`/evidence/${str(deploy.id)}`}>{str(deploy.commit_sha).slice(0, 12)} · {dayTime(str(deploy.created_at))}</Link> : <Bi k="ev.noDeploy" />}</Row>
      <Row label="ev.files" n={files.length}>
        <ul className="ev-list">{files.map((f) => <li key={str(f.id)}><span>{str(f.filename)}</span><code>{f.sha256 ? `sha256 ${str(f.sha256).slice(0, 16)}…` : <Bi k="ev.unhashed" />}</code></li>)}</ul>
      </Row>
      <Row label="ev.trace" n={trace.length}>
        <details><summary><Bi k="ev.openTrace" /></summary>
          <ol className="ev-trace">{trace.map((e, i) => <li key={i}><time>{dayTime(str(e.at))}</time> <b>{str(e.actor)}</b> {str(e.kind)} {str(e.detail)}</li>)}</ol>
        </details>
      </Row>
    </dl>
  );
}

/** The check page of one signed evidence bundle (RT-0517): verdict first, then what it attests, then the raw envelope. */
export function EvidencePage() {
  const id = useParams().id ?? '';
  const bundle = useQuery({ queryKey: ['evidence', id], queryFn: () => api.evidence(id), enabled: /^[0-9a-f-]{36}$/.test(id) });
  const checks = useQuery({ queryKey: ['evidence-check', id], queryFn: () => runChecks(bundle.data!), enabled: bundle.data !== undefined });
  const b = bundle.data;
  const predicate = obj(b?.statement.predicate);
  const title = b ? (b.kind === 'deploy' ? `Deploy ${b.commit_sha.slice(0, 12)}` : <Bi k="ev.delivery" vars={{ code: b.requests[0]?.code ?? '' }} />) : <Bi k="ev.bundle" />;
  return (
    <div className="ev">
      <header className="ev-head">
        <div>
          <span className="eyebrow"><Bi k="ev.eyebrow" /></span>
          <h1>{title}</h1>
          {b && <p className="muted small">{b.project_id} · {dayTime(b.created_at)} · {b.created_by}</p>}
        </div>
        {b && b.requests.length > 0 && (
          <nav className="ev-links" aria-label={both('ev.related')}>{b.requests.map((r) => <Link key={r.id} className="btn sm" to={`/r/${r.id}`}>{r.code}</Link>)}</nav>
        )}
      </header>
      {bundle.isPending && <p className="muted"><Bi k="ui.loading" />…</p>}
      {bundle.isError && <p className="ev-error" role="alert">{errorText(bundle.error)}</p>}
      {checks.isError && <p className="ev-error" role="alert"><Bi k="ev.selfCheckFailed" /> {errorText(checks.error)}</p>}
      {b && (
        <>
          <Verdict bundle={b} checks={checks.data} />
          <section className="ev-card" aria-label={both('ev.signed')}>
            <h2><Bi k={b.kind === 'deploy' ? 'ev.provenance' : 'ev.deliveryContent'} /></h2>
            {b.kind === 'deploy' ? <DeployFacts predicate={predicate} /> : <DeliveryFacts predicate={predicate} />}
            <div className="ev-actions">
              {b.has_sbom && <a className="btn sm" href={`/api/evidence/${b.id}/sbom`} download><Icon name="box" size={14} /><Bi k="ev.sbom" /></a>}
              <a className="btn sm ghost" href={`data:application/json,${encodeURIComponent(JSON.stringify(b.envelope))}`} download={`evidence-${b.id.slice(0, 8)}.dsse.json`}>
                <Icon name="report" size={14} /><Bi k="ev.dsse" />
              </a>
            </div>
          </section>
          <details className="ev-card ev-raw">
            <summary><Bi k="ev.statement" /></summary>
            <pre>{JSON.stringify(b.statement, null, 2)}</pre>
          </details>
        </>
      )}
    </div>
  );
}
