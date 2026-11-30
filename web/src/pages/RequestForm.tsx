import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { FIELD_HINTS, REQUEST_TYPES, shownFields, validateRequestInput, type RequestType, type TextField } from '@shared';
const ALL_EXTRAS = (Object.keys(FIELD_HINTS) as TextField[]).filter((field) => field !== 'description');
import { ApiError, api, fileUrl } from '../api';
import { useMe } from '../App';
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
/** The step a field is filled in, so an error sends the person back to the right screen. */
function stepOf(key: string): number {
  if (key === 'project_id' || key === 'type' || key === 'tenant_id') return 0;
  if (key === 'priority' || key === 'severity' || key === 'desired_date') return 2;
  return 1;
}

/**
 * Editing a request in four screens, each of which fits a phone without scrolling: where it belongs, what is needed,
 * pictures and urgency, then a last look before saving. New requests are collected by the AI chat (RT-1690), so the
 * form only serves /r/:id/edit.
 */
export function RequestForm() {
  const editId = Number(useParams().id);
  const me = useMe();
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects() });
  const existing = useQuery({ queryKey: ['request', editId], queryFn: () => api.request(editId) });
  const [form, setForm] = useState<Form>(EMPTY);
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
  const [step, setStep] = useState(0);

  useEffect(() => {
    if (!existing.data) return;
    const d = existing.data as unknown as Record<string, unknown>;
    const next: Form = {};
    for (const key of [...Object.keys(EMPTY), ...Object.keys(FIELD_HINTS)]) next[key] = (d[key] as string | null) ?? '';
    setForm(next);
  }, [existing.data]);

  const type = (REQUEST_TYPES as readonly string[]).includes(form.type ?? '') ? (form.type as RequestType) : null;
  const extras: TextField[] = type ? shownFields(type).filter((field) => field !== 'description') : ALL_EXTRAS;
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
      const saved = await api.update(editId, form);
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
      else toast(`Đã cập nhật ${saved.code}.`);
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
  const pickType = (picked: RequestType) => set('type', picked);

  const exit = `/r/${editId}`;
  if (existing.isPending) return <div className="page"><Loading lines={8} /></div>;
  if (existing.error) return <div className="page"><Failed error={existing.error} /></div>;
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
  const last = step === STEPS.length - 1;
  const sendLabel: Key = save.isPending ? 'btn.sending' : 'wiz.saveChanges';
  return (
    <form className="wiz" onSubmit={(event) => { event.preventDefault(); next(); }} noValidate>
      <header className="wiz-head">
        <div className="wiz-top">
          <span className="eyebrow"><Bi k="wiz.editing" vars={{ code: existing.data?.code ?? '' }} /> · <Bi k="wiz.step" vars={{ n: step + 1, total: STEPS.length }} /></span>
          <Link className="wiz-close" to={exit} aria-label={both('wiz.closeNoSave')}>×</Link>
        </div>
        <h1><Bi k={STEPS[step]!} /></h1>
        <div className="wiz-dots" aria-hidden="true">{STEPS.map((label, i) => <i key={label} className={i <= step ? 'on' : ''} />)}</div>
      </header>
      <div className="wiz-body" key={step}>
        {step === 0 && <StepWhere form={form} errors={errors} set={set} projects={projects.data} onTypePicked={pickType} tenants={tenants} />}
        {step === 1 && <StepWhat form={form} errors={errors} set={set} extras={extras} onImages={addImages} resolve={resolveImage} />}
        {step === 2 && <StepExtras form={form} errors={errors} set={set} files={files} onFiles={setFiles} maxBytes={me.upload.max_bytes} extensions={me.upload.extensions} />}
        {step === 3 && <StepReview form={form} projectName={projectName} fileCount={files.length} email={me.user.email} goTo={setStep} resolve={resolveImage} />}
      </div>
      <footer className="wiz-foot">
        {step > 0 && <button type="button" className="btn" onClick={() => setStep(step - 1)} disabled={save.isPending}><Bi k="btn.back" /></button>}
        <button type="submit" className="btn primary" disabled={save.isPending || (step === 0 && !form.project_id)}><Bi k={last ? sendLabel : 'wiz.continue'} /></button>
      </footer>
    </form>
  );
}
