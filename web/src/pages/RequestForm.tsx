import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { FIELD_HINTS, REQUEST_TYPES, shownFields, validateRequestInput, type RequestType, type TextField } from '@shared';
const ALL_EXTRAS = (Object.keys(FIELD_HINTS) as TextField[]).filter((field) => field !== 'description');
import { ApiError, api, fileUrl } from '../api';
import { useMe } from '../App';
import { Icon } from '../components/Icon';
import { checkFiles } from '../components/Files';
import { pastedName, refOf, resolverFrom, type ResolveImage } from '../components/rich/refs';
import { Failed, Loading, errorText, useToast } from '../components/ui';
import { useTenantRetry } from './form/useTenantRetry';
import { StepExtras, StepReview, StepWhat, StepWhere, type Form } from './form/steps';
import '../wizard.css';
import { Bi } from '../i18n/Bi';
import { both, type Key } from '../i18n';

const EMPTY: Form = { project_id: '', tenant_id: '', tenant_name: '', type: '', title: '', description: '', priority: 'normal', severity: '', desired_date: '' };
const MAX_FILES = 20;
const STEPS: Key[] = ['wiz.where', 'wiz.what', 'wiz.extrasLevel', 'wiz.review'];
/** A new request has no type or priority to pick (RT-0272): the AI classifies it after it is sent. */
const NEW_STEPS: Key[] = ['wiz.where', 'wiz.what', 'wiz.extrasDate', 'wiz.review'];
/** The step a field is filled in, so an error sends the person back to the right screen. */
function stepOf(key: string): number {
  if (key === 'project_id' || key === 'type' || key === 'tenant_id') return 0;
  if (key === 'priority' || key === 'severity' || key === 'desired_date') return 2;
  return 1;
}

/**
 * Filing (or editing) a request in four screens, each of which fits a phone without scrolling:
 * where it belongs, what is needed, pictures and urgency, then a last look before sending.
 */
export function RequestForm() {
  const params = useParams();
  const editId = params.id ? Number(params.id) : null;
  // A draft handed over by the voice assistant opens straight on the review (or the first screen that needs work).
  const handed = (useLocation().state as { draft?: Record<string, string | null> } | null)?.draft;
  const me = useMe();
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects() });
  const existing = useQuery({ queryKey: ['request', editId], queryFn: () => api.request(editId!), enabled: editId !== null });
  // RT-0284: /new?project=<id> opens with that project already chosen (a shared link, the hub's form screenshot).
  const [search] = useSearchParams();
  const [form, setForm] = useState<Form>(() => {
    if (!handed) return editId === null && search.get('project') ? { ...EMPTY, project_id: search.get('project') ?? '' } : EMPTY;
    const start: Form = { ...EMPTY };
    for (const [key, value] of Object.entries(handed)) if (typeof value === 'string') start[key] = value;
    return start;
  });
  const [files, setFiles] = useState<File[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const filesRef = useRef(files);
  filesRef.current = files;
  // Pictures pasted into the description: shown from memory until saved, then from the request's attachments.
  const pendingUrls = useRef(new Map<string, string>());
  const uploadedRef = useRef(new Map<string, string>());
  uploadedRef.current = new Map((existing.data?.attachments ?? []).filter((a) => a.comment_id === null).map((a) => [a.filename, fileUrl(a.id)]));
  const resolveImage = useCallback<ResolveImage>((src) => resolverFrom(uploadedRef.current, pendingUrls.current)(src), []);
  useEffect(() => () => { for (const url of pendingUrls.current.values()) URL.revokeObjectURL(url); }, []);
  const addImages = (incoming: File[]): string[] => {
    const now = Date.now();
    const named = incoming.map((file, i) => new File([file], pastedName(file, now, i), { type: file.type }));
    const { accepted, rejected } = checkFiles(named, me.upload.extensions, me.upload.max_bytes);
    const kept = accepted.slice(0, Math.max(0, MAX_FILES - filesRef.current.length));
    if (kept.length < accepted.length) rejected.push(`tối đa ${MAX_FILES} tệp mỗi lần gửi`);
    if (rejected.length) toast(`Chưa thêm được ảnh: ${rejected.join(' · ')}`, true);
    for (const file of kept) pendingUrls.current.set(file.name, URL.createObjectURL(file));
    filesRef.current = [...filesRef.current, ...kept];
    setFiles(filesRef.current);
    return kept.map((file) => refOf(file.name));
  };
  const [step, setStep] = useState(() => {
    if (!handed || editId !== null) return 0;
    const first = Object.keys(validateRequestInput(handed).errors).map(stepOf).sort()[0];
    return first ?? STEPS.length - 1;
  });

  useEffect(() => {
    if (!existing.data) return;
    const d = existing.data as unknown as Record<string, unknown>;
    const next: Form = {};
    for (const key of [...Object.keys(EMPTY), ...Object.keys(FIELD_HINTS)]) next[key] = (d[key] as string | null) ?? '';
    setForm(next);
  }, [existing.data]);

  const editing = editId !== null;
  const type = (REQUEST_TYPES as readonly string[]).includes(form.type ?? '') ? (form.type as RequestType) : null;
  const extras: TextField[] = type && editing ? shownFields(type).filter((field) => field !== 'description') : ALL_EXTRAS;
  const project = projects.data?.find((p) => p.id === form.project_id);
  const tenants = useTenantRetry(form.project_id ?? '', project?.kind === 'saas');
  const set = (key: string, value: string) => {
    // Another project has other customers: the choice is cleared with it.
    setForm((current) => (key === 'project_id' && value !== current.project_id
      ? { ...current, project_id: value, tenant_id: '', tenant_name: '' } : { ...current, [key]: value }));
    setErrors((current) => (current[key] ? { ...current, [key]: '' } : current));
  };

  const save = useMutation({
    mutationFn: async () => {
      const saved = editId === null ? await api.create(form) : await api.update(editId, form);
      const failed: string[] = [];
      for (const file of files) {
        try { await api.upload(saved.id, file, false); } catch (error) { failed.push(`${file.name}: ${errorText(error)}`); }
      }
      return { saved, failed };
    },
    onSuccess: ({ saved, failed }) => {
      void queryClient.invalidateQueries({ queryKey: ['requests'] });
      void queryClient.invalidateQueries({ queryKey: ['request', saved.id] });
      if (failed.length) toast(`Đã lưu ${saved.code}, nhưng chưa tải lên được: ${failed.join('; ')}`, true);
      else toast(editId === null ? `Đã gửi ${saved.code}. Cập nhật sẽ được gửi về e-mail của bạn.` : `Đã cập nhật ${saved.code}.`);
      navigate(`/r/${saved.id}`);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.fields) showErrors(error.fields);
      toast(errorText(error), true);
    },
  });

  const showErrors = (found: Record<string, string>) => {
    setErrors(found);
    const first = Object.keys(found).map(stepOf).sort()[0];
    if (first !== undefined) setStep(first);
  };
  /** Errors of the fields that live on this step and the ones before it. */
  const errorsUpTo = (upTo: number): Record<string, string> => {
    const { errors: found } = validateRequestInput(form);
    return Object.fromEntries(Object.entries(found).filter(([key]) => stepOf(key) <= upTo));
  };
  const next = () => {
    const found = errorsUpTo(step);
    if (Object.keys(found).length > 0) { showErrors(found); return; }
    setErrors({});
    if (step < STEPS.length - 1) setStep(step + 1);
    else save.mutate();
  };
  const pickType = (picked: RequestType) => {
    set('type', picked);
    // Picking the type is the last choice on the first screen, so move on without another tap.
    if (editId === null && form.project_id && step === 0) setStep(1);
  };

  const exit = editId === null ? '/' : `/r/${editId}`;
  if (editId !== null && existing.isPending) return <div className="page"><Loading lines={8} /></div>;
  if (editId !== null && existing.error) return <div className="page"><Failed error={existing.error} /></div>;
  if (existing.data && !existing.data.can_edit) {
    return (
      <div className="page"><div className="banner warn">
        <h3><Bi k="wiz.locked" /></h3>
        <p><Bi k="wiz.lockedText" /></p>
        <Link className="btn sm mt-3" to={exit}><Bi k="wiz.toRequest" /></Link>
      </div></div>
    );
  }

  const projectName = project?.name ?? existing.data?.project_name ?? '';
  const steps = editing ? STEPS : NEW_STEPS;
  const last = step === STEPS.length - 1;
  const sendLabel: Key = save.isPending ? 'btn.sending' : editId === null ? 'wiz.send' : 'wiz.saveChanges';
  return (
    <form className="wiz" onSubmit={(event) => { event.preventDefault(); next(); }} noValidate>
      <header className="wiz-head">
        <div className="wiz-top">
          <span className="eyebrow">{editId === null ? <Bi k="wiz.new" /> : <Bi k="wiz.editing" vars={{ code: existing.data?.code ?? '' }} />} · <Bi k="wiz.step" vars={{ n: step + 1, total: STEPS.length }} /></span>
          <Link className="wiz-close" to={exit} aria-label={both('wiz.closeNoSave')}>×</Link>
        </div>
        <h1><Bi k={steps[step]!} /></h1>
        <div className="wiz-dots" aria-hidden="true">{STEPS.map((label, i) => <i key={label} className={i <= step ? 'on' : ''} />)}</div>
      </header>
      <div className="wiz-body" key={step}>
        {editId === null && step < 2 && (
          <div className="wiz-shortcuts" aria-label={both('wiz.faster')}>
            <Link className="wiz-tile" to="/voice"><b><Icon name="mic" size={16} /> <Bi k="wiz.voice" /></b><span><Bi k="wiz.voiceSub" ai /></span></Link>
            <Link className="wiz-tile" to="/documents"><b><Icon name="doc" size={16} /> <Bi k="wiz.doc" /></b><span><Bi k="wiz.docSub" ai /></span></Link>
          </div>
        )}
        {step === 0 && <StepWhere form={form} errors={errors} set={set} projects={projects.data} onTypePicked={pickType} editing={editing} tenants={tenants} />}
        {step === 1 && <StepWhat form={form} errors={errors} set={set} extras={extras} onImages={addImages} resolve={resolveImage} />}
        {step === 2 && <StepExtras form={form} errors={errors} set={set} files={files} onFiles={setFiles} maxBytes={me.upload.max_bytes} extensions={me.upload.extensions} editing={editing} />}
        {step === 3 && <StepReview form={form} projectName={projectName} fileCount={files.length} email={me.user.email} editing={editId !== null} goTo={setStep} resolve={resolveImage} />}
      </div>
      <footer className="wiz-foot">
        {step > 0 && <button type="button" className="btn" onClick={() => setStep(step - 1)} disabled={save.isPending}><Bi k="btn.back" /></button>}
        <button type="submit" className="btn primary" disabled={save.isPending || (step === 0 && !form.project_id)}><Bi k={last ? sendLabel : 'wiz.continue'} /></button>
      </footer>
    </form>
  );
}
