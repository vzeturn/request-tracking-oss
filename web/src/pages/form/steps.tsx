import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  LIMITS, PRIORITIES, REQUEST_TYPES, SEVERITIES, type ProjectDto, type RequestType, type TextField,
} from '@shared';
import type { ResolveImage } from '../../components/rich/refs';
import { checkFiles } from '../../components/Files';
import RichText from '../../components/rich/RichText';
import { autosize, autosizeInput } from './autosize';
import type { TenantState } from './useTenantRetry';
import { Dialog, Field, fileSize } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { both, entry, t, tVi } from '../../i18n';

// The editor (Tiptap + ProseMirror) is the heaviest piece of the form; it loads only when the description step opens.
const RichEditor = lazy(() => import('../../components/rich/RichEditor'));

export type Form = Record<string, string>;
export interface StepProps { form: Form; errors: Record<string, string>; set: (key: string, value: string) => void }

/** What to write, per type — the one prompt that replaces the long list of separate boxes (the dictionary's prompt.*). */
const PROMPT_TYPES = new Set<string>(REQUEST_TYPES);

/** The prompt when no type is chosen: a new request is classified by the AI after it is sent (RT-0272). */
export const promptFor = (type: string | undefined): string => t(type && PROMPT_TYPES.has(type) ? `prompt.${type as RequestType}` : 'prompt.generic');

const Tile = ({ on, label, sub, onPick }: { on: boolean; label: ReactNode; sub?: ReactNode; onPick: () => void }) => (
  <button type="button" className={`wiz-tile${on ? ' on' : ''}`} aria-pressed={on} onClick={onPick}>
    <b>{label}</b>{sub && <span>{sub}</span>}
  </button>
);

export type TenantChoice = TenantState;

export function StepWhere({ form, errors, set, projects, onTypePicked, editing, tenants }: StepProps & {
  projects: ProjectDto[] | undefined; onTypePicked: (type: RequestType) => void; editing: boolean; tenants: TenantChoice;
}) {
  const type = form.type as RequestType | '';
  const project = projects?.find((p) => p.id === form.project_id);
  const pickTenant = (id: string) => {
    set('tenant_id', id);
    set('tenant_name', tenants.tenants.find((t) => t.tenant_id === id)?.name ?? '');
  };
  return (
    <>
      <div className="wiz-group">
        <div className="wiz-label"><Bi k="wiz.project" /> {errors.project_id && <span className="err" role="alert">{errors.project_id}</span>}</div>
        {!projects ? <div className="skeleton" /> : projects.length > 6 ? (
          <select className="select" value={form.project_id} onChange={(e) => set('project_id', e.target.value)} aria-label={both('wiz.project')}>
            <option value="">{t('wiz.pickProject')}</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        ) : (
          <div className="wiz-tiles">
            {projects.map((p) => <Tile key={p.id} on={form.project_id === p.id} label={p.name} onPick={() => set('project_id', p.id)} />)}
          </div>
        )}
      </div>
      {/* RT-0272: a SaaS project asks which customer; empty means the whole platform. */}
      {project?.kind === 'saas' && (
        <div className="wiz-group wiz-reveal">
          <label className="wiz-label" htmlFor="wiz-tenant"><Bi k="wiz.tenant" /> <span className="opt"><Bi k="ui.optional" /></span>
            {errors.tenant_id && <span className="err" role="alert">{errors.tenant_id}</span>}</label>
          <select id="wiz-tenant" className="select" value={form.tenant_id ?? ''} onChange={(e) => pickTenant(e.target.value)}>
            <option value="">{t('wiz.wholePlatform')}</option>
            {tenants.tenants.map((t) => <option key={t.tenant_id} value={t.tenant_id}>{t.name}</option>)}
            {form.tenant_id && !tenants.tenants.some((t) => t.tenant_id === form.tenant_id) && <option value={form.tenant_id}>{form.tenant_name || form.tenant_id}</option>}
          </select>
          <p className="hint wiz-note">
            <span role="status">
              <Bi
                k={tenants.available ? 'wiz.tenantEmpty' : tenants.permanent ? 'wiz.tenantNone'
                  : tenants.loading && tenants.attempt === 0 && !tenants.waiting ? 'wiz.tenantLoading'
                    : tenants.waiting || tenants.loading ? 'wiz.tenantWaking' : 'wiz.tenantSilent'}
                vars={{ n: tenants.attempt + 1 }}
              />
            </span>
            {!tenants.available && !tenants.permanent && (tenants.waiting || tenants.gaveUp) && <> <button type="button" className="btn ghost sm" onClick={tenants.retryNow}><Bi k="btn.retry" /></button></>}
          </p>
        </div>
      )}
      {/* Editing keeps the type (the requester may correct the AI); a new request is classified by the AI. */}
      {editing && form.project_id && (
        <div className="wiz-group wiz-reveal">
          <div className="wiz-label"><Bi k="wiz.type" /> {errors.type && <span className="err" role="alert">{errors.type}</span>}</div>
          <div className="wiz-tiles">
            {REQUEST_TYPES.map((kind) => <Tile key={kind} on={type === kind} label={<Bi k={`type.${kind}`} />} onPick={() => onTypePicked(kind)} />)}
          </div>
          <p className="hint wiz-note">{type ? entry(`type.${type}`).hint : <Bi k="wiz.typeHint" />}</p>
        </div>
      )}
      {!editing && form.project_id && <p className="hint wiz-note"><Bi k="wiz.noType" ai /></p>}
      {!form.project_id && projects && <p className="hint"><Bi k="wiz.pickFor" /></p>}
    </>
  );
}

export function StepWhat({ form, errors, set, extras, onImages, resolve }: StepProps & {
  extras: TextField[]; onImages: (files: File[]) => string[]; resolve: ResolveImage;
}) {
  const [more, setMore] = useState(false);
  const dialogBox = useRef<HTMLDivElement>(null);
  // Without field-sizing the boxes are measured again whenever their text changes (and when the dialog opens).
  useLayoutEffect(() => { dialogBox.current?.querySelectorAll('textarea').forEach(autosize); }, [form, more]);
  const filled = extras.filter((field) => (form[field] ?? '').trim()).length;
  const extraError = extras.some((field) => errors[field]);
  return (
    <>
      <div className={`field${errors.title ? ' invalid' : ''}`}>
        <label htmlFor="wiz-title"><Bi k="wiz.title" /></label>
        <input
          id="wiz-title" className="input" value={form.title ?? ''} maxLength={LIMITS.titleMax} enterKeyHint="next"
          placeholder={t('wiz.titlePh')} onChange={(e) => set('title', e.target.value)}
        />
        {errors.title && <span className="err" role="alert">{errors.title}</span>}
      </div>
      <div className={`field wiz-grow${errors.description ? ' invalid' : ''}`}>
        <label htmlFor="wiz-description"><Bi k="wiz.desc" /> <span className="opt"><Bi k="wiz.descOpt" /></span></label>
        <Suspense fallback={<textarea className="textarea" readOnly value={form.description ?? ''} placeholder={promptFor(form.type)} aria-busy="true" />}>
          <RichEditor
            id="wiz-description" value={form.description ?? ''} placeholder={promptFor(form.type)}
            onChange={(markdown) => set('description', markdown)} onImages={onImages} resolve={resolve}
          />
        </Suspense>
        {errors.description && <span className="err" role="alert">{errors.description}</span>}
      </div>
      {extras.length > 0 && (
        <button type="button" className={`btn ghost sm wiz-more${extraError ? ' danger' : ''}`} onClick={() => setMore(true)}>
          <Bi k={filled > 0 ? 'wiz.moreFilled' : 'wiz.moreAdd'} vars={{ n: filled }} />
        </button>
      )}
      {more && (
        <Dialog title={<Bi k="wiz.more" />} onClose={() => setMore(false)} footer={<button type="button" className="btn primary" onClick={() => setMore(false)}><Bi k="wiz.done" /></button>}>
          <div className="stack" ref={dialogBox}>
            {extras.map((field) => (
              <Field key={field} label={<Bi k={`field.${field}`} />} hint={<Bi k={`fieldHint.${field}`} />} error={errors[field]}>
                <textarea className="textarea" rows={3} ref={autosize} value={form[field] ?? ''} maxLength={LIMITS.textMax} onInput={autosizeInput} onChange={(e) => set(field, e.target.value)} />
              </Field>
            ))}
          </div>
        </Dialog>
      )}
    </>
  );
}

export function StepExtras({ form, errors, set, files, onFiles, maxBytes, extensions, editing }: StepProps & {
  files: File[]; onFiles: (files: File[]) => void; maxBytes: number; extensions: string[]; editing: boolean;
}) {
  const camera = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState('');
  const add = (incoming: File[]) => {
    const { accepted, rejected } = checkFiles(incoming, extensions, maxBytes);
    setProblem(rejected.join(' · '));
    if (accepted.length) onFiles([...files, ...accepted].slice(0, 20));
  };
  const previews = useMemo(() => files.map((file) => (file.type.startsWith('image/') ? URL.createObjectURL(file) : null)), [files]);
  useEffect(() => () => previews.forEach((url) => url && URL.revokeObjectURL(url)), [previews]);
  const pick = (event: React.ChangeEvent<HTMLInputElement>) => { add([...(event.target.files ?? [])]); event.target.value = ''; };

  return (
    <>
      <div className="wiz-group">
        <div className="wiz-label"><Bi k="wiz.files" /> <span className="opt"><Bi k="ui.optional" /></span></div>
        <div className="wiz-pick">
          <button type="button" className="btn" onClick={() => camera.current?.click()}><Bi k="wiz.photo" /></button>
          <button type="button" className="btn" onClick={() => picker.current?.click()}><Bi k="wiz.pick" /></button>
          <input ref={camera} type="file" hidden accept="image/*" capture="environment" onChange={pick} />
          <input ref={picker} type="file" hidden multiple accept={extensions.map((e) => `.${e}`).join(',')} onChange={pick} />
        </div>
        {files.length > 0 ? (
          <div className="wiz-shots">
            {files.map((file, i) => (
              <div className="wiz-shot" key={`${file.name}-${i}`} title={file.name}>
                {previews[i] ? <img src={previews[i]!} alt={file.name} /> : <span>{file.name.split('.').pop()}</span>}
                <button type="button" aria-label={both('wiz.drop', { name: file.name })} onClick={() => onFiles(files.filter((_, j) => j !== i))}>×</button>
              </div>
            ))}
          </div>
        ) : <p className="hint wiz-note"><Bi k="wiz.filesHint" vars={{ max: fileSize(maxBytes) }} /></p>}
        {problem && <span className="err" role="alert">{problem}</span>}
      </div>
      {editing && <div className="wiz-group">
        <div className="wiz-label"><Bi k="wiz.priority" /></div>
        <div className="wiz-seg" role="group" aria-label={both('wiz.priority')}>
          {PRIORITIES.map((p) => (
            <button type="button" key={p} className={form.priority === p ? 'on' : ''} aria-pressed={form.priority === p} onClick={() => set('priority', p)}><Bi k={`prio.${p}`} /></button>
          ))}
        </div>
      </div>}
      {editing && form.type === 'bug' && (
        <div className="wiz-group">
          <div className="wiz-label"><Bi k="wiz.severity" /> {errors.severity && <span className="err" role="alert">{errors.severity}</span>}</div>
          <div className="wiz-tiles">
            {SEVERITIES.map((s) => (
              <Tile key={s} on={form.severity === s} label={<Bi k={`sevName.${s}`} />} sub={<Bi k={`sevSub.${s}`} />} onPick={() => set('severity', s)} />
            ))}
          </div>
        </div>
      )}
      <div className={`field${errors.desired_date ? ' invalid' : ''}`}>
        <label htmlFor="wiz-date"><Bi k="wiz.date" /> <span className="opt"><Bi k="ui.optional" /></span></label>
        <input id="wiz-date" className="input" type="date" value={form.desired_date ?? ''} onChange={(e) => set('desired_date', e.target.value)} />
        {errors.desired_date && <span className="err" role="alert">{errors.desired_date}</span>}
      </div>
    </>
  );
}

export function StepReview({ form, projectName, fileCount, email, editing, goTo, resolve }: {
  form: Form; projectName: string; fileCount: number; email: string; editing: boolean; goTo: (step: number) => void;
  resolve: ResolveImage;
}) {
  const type = form.type as RequestType;
  const priority = PRIORITIES.find((p) => p === form.priority);
  const severity = SEVERITIES.find((s) => s === form.severity);
  const level: ReactNode[] = [
    editing && priority ? <Bi key="p" k="wiz.prioIs" vars={{ name: t(`prio.${priority}`).toLowerCase() }} viVars={{ name: tVi(`prio.${priority}`).toLowerCase() }} /> : <Bi key="p" k="wiz.prioAi" ai />,
    editing && severity ? <Bi key="s" k={`sevName.${severity}`} /> : null,
    form.desired_date ? <Bi key="d" k="wiz.before" vars={{ d: form.desired_date.split('-').reverse().join('/') }} /> : null,
    fileCount > 0 ? <Bi key="f" k="wiz.newFiles" vars={{ n: fileCount }} /> : null,
  ].filter(Boolean).flatMap((node, i) => (i === 0 ? [node] : [' · ', node]));
  return (
    <>
      <div className="wiz-review">
        <button type="button" onClick={() => goTo(0)}>
          <small><Bi k={editing ? 'wiz.whereEdit' : 'wiz.whereNew'} /></small>
          <b>{projectName} · {form.tenant_name || <Bi k="wiz.wholePlatform" />}{editing && REQUEST_TYPES.includes(type) && <> · <Bi k={`type.${type}`} /></>}</b>
        </button>
        {/* Not one big button: the description shows its real pictures, and a picture is a link of its own. */}
        <div className="wiz-grow wiz-content">
          <button type="button" onClick={() => goTo(1)}><small><Bi k="wiz.content" /></small><b>{form.title}</b></button>
          <div className="wiz-content-body"><RichText markdown={form.description ?? ''} resolve={resolve} /></div>
        </div>
        <button type="button" onClick={() => goTo(2)}><small><Bi k={editing ? 'wiz.levelEdit' : 'wiz.levelNew'} /></small><b>{level}</b></button>
      </div>
      <p className="hint wiz-note">
        <Bi k={editing ? 'wiz.ownerSees' : 'wiz.ownerReviews'} /> <Bi k="wiz.updatesTo" /> <b>{email}</b><Bi k="wiz.emailOpens" />
      </p>
    </>
  );
}
