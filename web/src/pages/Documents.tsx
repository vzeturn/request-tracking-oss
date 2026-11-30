import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { Priority, RequestType } from '@shared';
import { api, type SplitItem, type SplitResult } from '../api';
import { useMe } from '../App';
import { errorText } from '../components/ui';
import '../voice.css';
import { Bi } from '../i18n/Bi';
import { both, t } from '../i18n';

const MAX_FILES = 5;

const MAX_FILE_MB = 15;
const MAX_TOTAL_MB = 20;

interface Outcome { id: number; code: string; title: string; missing: string[] }

/** Hand over PDF, Word, Excel, PowerPoint, images or links; the assistant splits them into separate requests. */
export function Documents() {
  const me = useMe();
  const navigate = useNavigate();
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects() });
  const input = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [links, setLinks] = useState('');
  const [note, setNote] = useState('');
  const [result, setResult] = useState<SplitResult | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [created, setCreated] = useState<Outcome[]>([]);
  const [failure, setFailure] = useState('');
  const [projectId, setProjectId] = useState('');
  const [tenantId, setTenantId] = useState('');
  const tenants = useQuery({
    queryKey: ['project-tenants', projectId], queryFn: () => api.projectTenants(projectId), enabled: projectId !== '', staleTime: 5 * 60_000,
  });
  const tenantList = tenants.data?.available ? tenants.data.tenants : [];
  const tenantName = tenantList.find((t) => t.tenant_id === tenantId)?.name ?? '';

  const analyze = useMutation({
    mutationFn: () => {
      const form = new FormData();
      files.forEach((f) => form.append('files', f));
      form.append('links', links);
      form.append('note', note);
      form.append('project_id', projectId);
      form.append('tenant_id', tenantId);
      form.append('tenant_name', tenantName);
      return api.analyze(form);
    },
    onSuccess: (data) => {
      setFailure(''); setCreated([]); setResult(data);
      setPicked(new Set(data.items.flatMap((item, i) => (item.ready ? [i] : []))));
    },
    onError: (error) => setFailure(errorText(error)),
  });

  const make = useMutation({
    mutationFn: async () => {
      const order = [...picked].sort((a, b) => a - b);
      for (const index of order) {
        const draft = result!.items[index]!.draft;
        const request = await api.create({ ...draft, severity: draft.severity ?? '' });
        const missing: string[] = [];
        // The originals travel with each request, so whoever works on it can open the source; a failed copy is reported.
        for (const file of files) {
          try { await api.upload(request.id, file, false); } catch (error) { missing.push(`${file.name} (${errorText(error)})`); }
        }
        // Each request shows up as soon as it exists, so a later failure never hides what was already created.
        setCreated((list) => [...list, { id: request.id, code: request.code, title: request.title, missing }]);
        setPicked((s) => { const n = new Set(s); n.delete(index); return n; });
      }
    },
    onSuccess: () => { setFailure(''); setResult(null); setFiles([]); setLinks(''); setNote(''); },
    onError: (error) => setFailure(`${errorText(error)} ${t('docs.keepMade')}`),
  });

  const accept = (me.upload.analyze_extensions ?? []).map((e) => `.${e}`).join(',');
  const add = (list: FileList | null) => {
    if (!list) return;
    const chosen = Array.from(list);
    const tooBig = chosen.filter((f) => f.size > MAX_FILE_MB * 1024 * 1024).map((f) => f.name);
    const next = [...files, ...chosen.filter((f) => f.size <= MAX_FILE_MB * 1024 * 1024)];
    const problems = [
      tooBig.length ? `${tooBig.join(', ')} vượt quá ${MAX_FILE_MB} MB.` : '',
      next.length > MAX_FILES ? `Mỗi lần tối đa ${MAX_FILES} tệp; đã bỏ bớt các tệp sau cùng.` : '',
    ].filter(Boolean).join(' ');
    setFiles(next.slice(0, MAX_FILES));
    setFailure(problems);
    if (input.current) input.current.value = '';
  };
  const totalMb = files.reduce((sum, f) => sum + f.size, 0) / 1024 / 1024;
  const busy = analyze.isPending || make.isPending;
  const canRun = (files.length > 0 || links.trim().length > 0) && totalMb <= MAX_TOTAL_MB && !busy;
  const toggle = (i: number) => setPicked((s) => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; });
  const nameOf = (id: string | null | undefined) => projects.data?.find((p) => p.id === id)?.name;

  return (
    <div className="voice">
      <header className="voice-head">
        <div>
          <span className="eyebrow"><Bi k="voice.eyebrow" /></span>
          <h1><Bi k="docs.title" /></h1>
        </div>
        <div className="voice-tools">
          <Link className="btn sm ghost" to="/voice"><Bi k="wiz.voice" /></Link>
          <Link className="btn sm ghost" to="/new"><Bi k="chat.useForm" /></Link>
        </div>
      </header>

      {created.length > 0 && (
        <section className="docs-box" role="status">
          <h2><Bi k="docs.made" vars={{ n: created.length }} /></h2>
          <ul>{created.map((c) => (
            <li key={c.id}>
              <Link to={`/r/${c.id}`}>{c.code}</Link> · {c.title}
              {c.missing.length > 0 && <div className="small docs-skip-line"><Bi k="docs.notAttached" /> {c.missing.join('; ')}. <Bi k="docs.attachByHand" /></div>}
            </li>
          ))}</ul>
        </section>
      )}

      <div className="voice-grid">
        <section className="voice-chat docs-in" aria-label={both('docs.sources')}>
          <h2><Bi k="docs.sourcesTitle" /></h2>
          <p className="muted small"><Bi k="docs.kinds" vars={{ n: MAX_FILES }} /></p>
          <input ref={input} type="file" multiple accept={accept} onChange={(e) => add(e.target.files)} hidden aria-label={both('docs.pick')} />
          <button type="button" className="btn" onClick={() => input.current?.click()} disabled={busy || files.length >= MAX_FILES}><Bi k="docs.pick" /></button>
          {files.length > 0 && (
            <ul className="docs-files">
              {files.map((f, i) => (
                <li key={`${f.name}-${i}`}><span>{f.name}</span><button type="button" className="link" onClick={() => setFiles(files.filter((_, j) => j !== i))} aria-label={both('wiz.drop', { name: f.name })}><Bi k="btn.remove" /></button></li>
              ))}
            </ul>
          )}
          {totalMb > MAX_TOTAL_MB && <p className="small docs-skip-line" role="alert"><Bi k="docs.tooMuch" vars={{ mb: totalMb.toFixed(1), max: MAX_TOTAL_MB }} /></p>}
          <div className="docs-scope">
            <div>
              <label className="field-label" htmlFor="docs-project"><Bi k="docs.project" /></label>
              <select id="docs-project" className="input" value={projectId} disabled={busy}
                onChange={(e) => { setProjectId(e.target.value); setTenantId(''); }}>
                <option value="">{t('docs.auto')}</option>
                {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
            {projectId && tenantList.length > 0 && (
              <div>
                <label className="field-label" htmlFor="docs-tenant"><Bi k="docs.tenant" /></label>
                <select id="docs-tenant" className="input" value={tenantId} disabled={busy} onChange={(e) => setTenantId(e.target.value)}>
                  <option value="">{t('docs.auto')}</option>
                  {tenantList.map((t) => <option key={t.tenant_id} value={t.tenant_id}>{t.name}</option>)}
                </select>
              </div>
            )}
            {projectId && tenants.isFetching && <p className="small muted"><Bi k="wiz.tenantLoading" /></p>}
          </div>
          <label className="field-label" htmlFor="docs-links"><Bi k="docs.links" /></label>
          <textarea id="docs-links" className="input" rows={3} value={links} onChange={(e) => setLinks(e.target.value)} disabled={busy} placeholder="https://…" />
          <label className="field-label" htmlFor="docs-note"><Bi k="docs.note" /></label>
          <input id="docs-note" className="input" value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} disabled={busy} placeholder={t('docs.notePh')} />
          <button type="button" className="btn primary" disabled={!canRun} onClick={() => analyze.mutate()}><Bi k={analyze.isPending ? 'docs.analysing' : 'docs.analyse'} /></button>
          {failure && <p className="bubble err" role="alert">{failure}</p>}
        </section>

        <aside className="voice-draft" aria-label={both('docs.result')}>
          <h2><Bi k="docs.resultTitle" /></h2>
          {!result ? <p className="muted"><Bi k="docs.resultSoon" /></p> : (
            <>
              <p>{result.summary}</p>
              {result.notes && <p className="small muted">{result.notes}</p>}
              {result.skipped.length > 0 && <ul className="small docs-skip">{result.skipped.map((s) => <li key={s.name}><b>{s.name}</b>: {s.reason}</li>)}</ul>}
              {result.items.length === 0 && <p className="muted"><Bi k="docs.none" /></p>}
              <ol className="docs-items">
                {result.items.map((item: SplitItem, i) => (
                  <li key={i} className={picked.has(i) ? 'on' : ''}>
                    <label className="docs-pick">
                      <input type="checkbox" checked={picked.has(i)} disabled={!item.ready || busy} onChange={() => toggle(i)} />
                      <b>{item.draft.title || <Bi k="docs.noTitle" />}</b>
                    </label>
                    <div className="small muted">
                      {nameOf(item.draft.project_id) ?? <Bi k="docs.noProject" />}{item.draft.tenant_name ? ` · ${item.draft.tenant_name}` : ''} · {item.draft.type ? <Bi k={`type.${item.draft.type as RequestType}`} /> : <Bi k="docs.noType" />} · <Bi k={`prio.${(item.draft.priority as Priority) || 'normal'}`} />
                    </div>
                    <p className="docs-desc">{item.draft.description}</p>
                    {!item.ready && (
                      <p className="voice-gaps small"><Bi k="chat.missing" /> {Object.values(item.gaps).join(' ')}{' '}
                        <button type="button" className="link" onClick={() => navigate('/new', { state: { draft: item.draft } })}><Bi k="docs.fillForm" /></button>
                      </p>
                    )}
                  </li>
                ))}
              </ol>
              {picked.size > 0 && (
                <button type="button" className="btn primary" disabled={busy} onClick={() => make.mutate()}>
                  <Bi k={make.isPending ? 'chat.creating' : 'docs.create'} vars={{ n: picked.size }} />
                </button>
              )}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
