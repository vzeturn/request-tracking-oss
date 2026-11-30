import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ApiError, api, type LibraryProject, type OnboardingField, type OnboardingResult, type OnboardingState, type OnboardingStep,
  type OnboardingStepInput, type OnboardingValue, type StepUpState,
} from '../../api';
import { Failed, Field, Loading, dayTime, errorText } from '../../components/ui';
import { CopyLine } from './People';
import { StepUpPanel } from './StepUp';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

/**
 * "Tạo khách hàng" for SaaS projects (ADR 0042): the project defines the steps and decides when the customer is ready to
 * go live; the hub draws one step per page, a review page and the readiness checklist. Values are never kept by the
 * hub; a secret typed here stays in this component until its step is saved, and the first admin's temporary password
 * is shown once on the confirmation page.
 */

type Values = Record<string, OnboardingValue>;
type Stage =
  | { kind: 'step'; index: number }
  | { kind: 'review' }
  | { kind: 'stepup'; state: StepUpState; retry: OnboardingStepInput; back: { kind: 'step'; index: number } | { kind: 'review' } }
  | { kind: 'done'; result: OnboardingResult }
  | { kind: 'cancelled' };

const blank = (field: OnboardingField): OnboardingValue => (field.type === 'checkbox' ? false : '');
const INPUT_TYPE: Partial<Record<OnboardingField['type'], string>> = {
  email: 'email', phone: 'tel', url: 'url', number: 'number', date: 'date', secret: 'password',
};

function shown(field: OnboardingField, value: OnboardingValue | undefined): string {
  if (field.type === 'secret') return 'Đã gửi cho dự án (không hiển thị lại)';
  if (value === undefined || value === '') return '—';
  if (field.type === 'checkbox') return value === true ? 'Có' : 'Không';
  if (field.type === 'select') return field.options.find((o) => o.value === String(value))?.label ?? String(value);
  return String(value);
}

export function OnboardingWizard({ project, draftId, close }: { project: LibraryProject; draftId?: string; close: () => void }) {
  const queryClient = useQueryClient();
  const schema = useQuery({ queryKey: ['onboarding-schema', project.id], queryFn: () => api.onboardingSchema(project.id), retry: false });
  const draft = useQuery({
    queryKey: ['onboarding', project.id, draftId], queryFn: () => api.onboardingState(project.id, draftId!), enabled: Boolean(draftId), retry: false,
  });
  const [state, setState] = useState<OnboardingState | null>(null);
  const [stage, setStage] = useState<Stage>({ kind: 'step', index: 0 });
  const [values, setValues] = useState<Values>({});
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  // A resumed draft opens on the step the project says is next.
  useEffect(() => {
    if (!draft.data || !schema.data || state) return;
    setState(draft.data);
    setValues(draft.data.values);
    const next = schema.data.steps.findIndex((s) => s.id === draft.data.current_step);
    setStage(next >= 0 ? { kind: 'step', index: next } : { kind: 'review' });
  }, [draft.data, schema.data, state]);
  useEffect(() => { heading.current?.focus(); }, [stage.kind, stage.kind === 'step' ? stage.index : -1]);

  if (schema.isPending || (draftId && draft.isPending)) return <Loading lines={4} />;
  if (schema.error) return <Failed error={schema.error} retry={() => void schema.refetch()} />;
  if (draft.error) return <Failed error={draft.error} retry={() => void draft.refetch()} />;
  const steps = schema.data.steps;

  const submit = async (input: OnboardingStepInput, after: (result: OnboardingResult) => void) => {
    setBusy(true);
    setError('');
    setErrors({});
    try {
      const result = await api.onboardingStep(project.id, input);
      if (result.state) { setState(result.state); setValues((v) => ({ ...result.state!.values, ...stripSecrets(v, steps) })); }
      if (!result.ok) {
        setErrors(result.field_errors ?? {});
        setError(result.code === 'NOT_READY' ? 'Dự án chưa xác nhận khách hàng sẵn sàng triển khai; xem các mục chưa đạt bên dưới.'
          : result.code === 'UNSUPPORTED' ? 'Dự án chưa hỗ trợ thao tác này.' : result.message || `Dự án từ chối (${result.code ?? 'lỗi'}).`);
        return;
      }
      void queryClient.invalidateQueries({ queryKey: ['library'] });
      void queryClient.invalidateQueries({ queryKey: ['onboarding', project.id] });
      after(result);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'STEP_UP') {
        const back = stage.kind === 'step' ? stage : { kind: 'review' as const };
        try { setStage({ kind: 'stepup', state: await api.stepUp(), retry: input, back }); } catch (inner) { setError(errorText(inner)); }
      } else {
        if (e instanceof ApiError && e.fields) setErrors(e.fields);
        setError(errorText(e));
      }
    } finally { setBusy(false); }
  };

  const afterStep = (index: number) => () => setStage(index + 1 < steps.length ? { kind: 'step', index: index + 1 } : { kind: 'review' });

  const saveStep = (step: OnboardingStep, index: number) => {
    const missing: Record<string, string> = {};
    for (const f of step.fields) {
      const v = values[f.id];
      if (f.required && (v === undefined || v === '' || v === false)) missing[f.id] = `Nhập ${f.label.toLowerCase()}.`;
    }
    if (!state && reason.trim().length < 5) missing.reason = 'Nêu lý do (ít nhất 5 ký tự).';
    if (Object.keys(missing).length) { setErrors(missing); setError('Còn thông tin chưa nhập.'); return; }
    const payload: Values = {};
    for (const f of step.fields) {
      const v = values[f.id] ?? blank(f);
      payload[f.id] = f.type === 'number' && v !== '' ? Number(v) : v;
    }
    void submit(
      { op: 'save', step_id: step.id, values: payload, ...(state ? { onboarding_id: state.onboarding_id } : { reason: reason.trim() }) },
      afterStep(index),
    );
  };

  const finish = () => state && void submit({ op: 'finish', onboarding_id: state.onboarding_id }, (result) => setStage({ kind: 'done', result }));
  const cancel = () => state && void submit({ op: 'cancel', onboarding_id: state.onboarding_id }, () => setStage({ kind: 'cancelled' }));

  if (stage.kind === 'done') return <Done project={project} result={stage.result} close={close} />;
  if (stage.kind === 'cancelled') {
    return (
      <div className="stack">
        <div className="banner info" role="status"><h3><Bi k="ob.cancelled" /></h3><p><Bi k="ob.cancelledBody" /></p></div>
        <div><button type="button" className="btn" onClick={close}><Bi k="ob.backToList" /></button></div>
      </div>
    );
  }

  const current = stage.kind === 'step' ? stage.index : steps.length;
  const done = new Set(state?.completed_steps ?? []);
  return (
    <div className="stack ob">
      <div className="spread ob-head">
        <h2 ref={heading} tabIndex={-1}>{state?.name ? <><Bi k="ob.create" /> · {state.name}</> : <Bi k="ob.createNew" />}</h2>
        <button type="button" className="btn ghost sm" onClick={close}>Lưu nháp và thoát</button>
      </div>
      <ol className="ob-steps" aria-label={both('ob.steps')}>
        {[...steps.map((s) => ({ id: s.id, title: s.title })), { id: '__review', title: <Bi k="ob.reviewStep" /> as ReactNode }].map((s, i) => {
          const firstOpen = steps.findIndex((x) => !done.has(x.id));
          const reachable = Boolean(state) && (i === steps.length ? firstOpen < 0 : done.has(s.id) || i === firstOpen);
          const status = i === current ? 'current' : done.has(s.id) ? 'done' : 'todo';
          return (
            <li key={s.id} className={`ob-step ${status}`} aria-current={i === current ? 'step' : undefined}>
              <button type="button" className="ob-step-btn" disabled={!reachable || i === current || busy}
                onClick={() => setStage(i === steps.length ? { kind: 'review' } : { kind: 'step', index: i })}>
                <span className="ob-dot num" aria-hidden="true">{status === 'done' ? '✓' : i + 1}</span>
                <span className="ob-label">{s.title}<span className="sr-only">{status === 'done' ? ' (done, đã xong)' : status === 'current' ? ' (current, đang làm)' : ''}</span></span>
              </button>
            </li>
          );
        })}
      </ol>

      {error && (
        <div className="banner danger ob-summary" role="alert">
          <h3>{error}</h3>
          {Object.keys(errors).length > 0 && (
            <ul>{Object.entries(errors).map(([id, message]) => <li key={id}><a href={`#ob-${id}`}>{message}</a></li>)}</ul>
          )}
        </div>
      )}

      {stage.kind === 'stepup' ? (
        <StepUpPanel state={stage.state} done={() => {
          const { retry, back } = stage;
          setStage(back);
          void submit(retry, back.kind === 'step' ? afterStep(back.index) : (r) => setStage({ kind: 'done', result: r }));
        }} />
      ) : stage.kind === 'step' ? (
        <form className="stack" noValidate onSubmit={(e) => { e.preventDefault(); saveStep(steps[stage.index]!, stage.index); }}>
          <div className="stack-s">
            <p className="small ob-count"><Bi k="ob.stepN" vars={{ n: stage.index + 1, total: steps.length }} /></p>
            <h3 className="ob-title">{steps[stage.index]!.title}</h3>
            {steps[stage.index]!.description && <p className="hint">{steps[stage.index]!.description}</p>}
          </div>
          {!state && stage.index === 0 && (
            <div id="ob-reason">
              <Field label={<Bi k="ob.reason" />} required hint={<Bi k="ob.reasonHint" />} error={errors.reason} count={`${reason.length}/500`}>
                <input className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
              </Field>
            </div>
          )}
          {steps[stage.index]!.fields.map((f) => (
            <FieldInput key={f.id} field={f} value={values[f.id]} error={errors[f.id]} set={(v) => setValues((old) => ({ ...old, [f.id]: v }))} />
          ))}
          <div className="row">
            {stage.index > 0 && <button type="button" className="btn ghost" disabled={busy} onClick={() => setStage({ kind: 'step', index: stage.index - 1 })}><Bi k="btn.back" /></button>}
            <button type="submit" className="btn primary" disabled={busy}><Bi k={busy ? 'btn.saving' : stage.index + 1 < steps.length ? 'ob.saveNext' : 'ob.saveReview'} /></button>
          </div>
        </form>
      ) : (
        <Review steps={steps} values={values} state={state} busy={busy} edit={(i) => setStage({ kind: 'step', index: i })}
          finish={finish} confirmCancel={confirmCancel} setConfirmCancel={setConfirmCancel} cancel={cancel} />
      )}
    </div>
  );
}

/** Secrets typed in this session are not kept once their step is saved. */
function stripSecrets(values: Values, steps: OnboardingStep[]): Values {
  const secret = new Set(steps.flatMap((s) => s.fields.filter((f) => f.type === 'secret').map((f) => f.id)));
  return Object.fromEntries(Object.entries(values).filter(([k]) => !secret.has(k)));
}

function FieldInput({ field, value, error, set }: { field: OnboardingField; value: OnboardingValue | undefined; error?: string; set: (v: OnboardingValue) => void }) {
  const text = value === undefined || typeof value === 'boolean' ? '' : String(value);
  const common = { id: `ob-${field.id}`, 'aria-invalid': error ? true : undefined, required: field.required };
  if (field.type === 'checkbox') {
    return (
      <div className={`field${error ? ' invalid' : ''}`}>
        <label className="row"><input type="checkbox" {...common} checked={value === true} onChange={(e) => set(e.target.checked)} />{field.label}</label>
        {field.hint && <div className="hint">{field.hint}</div>}
        {error && <span className="err" role="alert">{error}</span>}
      </div>
    );
  }
  return (
    <Field label={field.label} required={field.required} hint={field.hint || undefined} error={error}
      count={field.max && (field.type === 'text' || field.type === 'textarea') ? `${text.length}/${field.max}` : undefined}>
      {field.type === 'select' ? (
        <select className="select" {...common} value={text} onChange={(e) => set(e.target.value)}>
          <option value="">— Choose · Chọn —</option>
          {field.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      ) : field.type === 'textarea' ? (
        <textarea className="textarea" rows={3} {...common} value={text} maxLength={field.max ?? 5000} onChange={(e) => set(e.target.value)} />
      ) : (
        <input className="input" {...common} type={INPUT_TYPE[field.type] ?? 'text'} value={text} maxLength={field.max ?? 5000}
          autoComplete={field.type === 'secret' ? 'new-password' : 'off'} onChange={(e) => set(e.target.value)} />
      )}
    </Field>
  );
}

function Review(props: {
  steps: OnboardingStep[]; values: Values; state: OnboardingState | null; busy: boolean; edit: (index: number) => void; finish: () => void;
  confirmCancel: boolean; setConfirmCancel: (v: boolean) => void; cancel: () => void;
}) {
  const { steps, values, state, busy } = props;
  const readiness = state?.readiness ?? [];
  const open = readiness.filter((r) => !r.ok).length;
  return (
    <div className="stack">
      <h3 className="ob-title"><Bi k="ob.reviewTitle" /></h3>
      {steps.map((s, i) => (
        <section key={s.id} className="ob-review">
          <div className="spread"><h4>{s.title}</h4><button type="button" className="btn ghost sm" onClick={() => props.edit(i)}><Bi k="btn.edit" /><span className="sr-only"> {s.title}</span></button></div>
          <dl className="kv">{s.fields.map((f) => <Fragment key={f.id}><dt>{f.label}</dt><dd>{shown(f, values[f.id])}</dd></Fragment>)}</dl>
        </section>
      ))}
      <section className="ob-review" aria-labelledby="ob-ready">
        <h4 id="ob-ready"><Bi k="ob.ready" /> {readiness.length > 0 && <span className="small">(<Bi k="ob.passed" vars={{ n: readiness.length - open, total: readiness.length }} />)</span>}</h4>
        {readiness.length === 0 ? <p className="hint"><Bi k="ob.noChecks" /></p> : (
          <ul className="ob-checks">
            {readiness.map((r) => (
              <li key={r.id} className={`check${r.ok ? ' ok' : ''}`}><i aria-hidden="true" /><span>{r.label}<span className="sr-only">{r.ok ? ': passed, đạt' : ': not passed, chưa đạt'}</span>{r.detail && <span className="hint"> — {r.detail}</span>}</span></li>
            ))}
          </ul>
        )}
      </section>
      {!state?.ready && <p className="hint"><Bi k="ob.finishHint" /></p>}
      <div className="row ob-actions">
        <button type="button" className="btn primary" disabled={busy || !state?.ready} onClick={props.finish}><Bi k={busy ? 'ob.working' : 'ob.finish'} /></button>
        {state && !props.confirmCancel && <button type="button" className="btn ghost" disabled={busy} onClick={() => props.setConfirmCancel(true)}><Bi k="ob.cancel" /></button>}
        {state && props.confirmCancel && (
          <span className="row" role="group" aria-label={both('ob.confirmCancel')}>
            <span className="small"><Bi k="ob.cancelQ" /></span>
            <button type="button" className="btn danger sm" disabled={busy} onClick={props.cancel}><Bi k="ob.cancel" /></button>
            <button type="button" className="btn ghost sm" onClick={() => props.setConfirmCancel(false)}><Bi k="ob.keep" /></button>
          </span>
        )}
      </div>
    </div>
  );
}

function Done({ project, result, close }: { project: LibraryProject; result: OnboardingResult; close: () => void }) {
  return (
    <div className="stack">
      <div className="banner ok" role="status">
        <h3><Bi k="ob.doneTitle" /></h3>
        <p><Bi k="ob.doneBody" vars={{ name: result.state?.name || 'Customer', project: project.name, id: result.audit_id }} viVars={{ name: result.state?.name || 'Khách hàng', project: project.name, id: result.audit_id }} /></p>
      </div>
      <dl className="kv">
        {result.state?.tenant_id && <><dt>Mã khách hàng</dt><dd className="num">{result.state.tenant_id}</dd></>}
        {result.console_url && <><dt><Bi k="lib.console" /></dt><dd><a href={result.console_url} target="_blank" rel="noopener noreferrer">{result.console_url}</a></dd></>}
      </dl>
      {result.admin_login && <CopyLine label="ob.adminLogin" value={result.admin_login} />}
      {result.temp_password && (
        <>
          <CopyLine label="ob.tempPassword" value={result.temp_password} />
          <p className="hint"><Bi k="ob.tempHint" /></p>
        </>
      )}
      <div><button type="button" className="btn primary" onClick={close}><Bi k="ob.backToList" /></button></div>
    </div>
  );
}

/** Drafts still in progress, newest first, for the organisation's admins. */
export function OnboardingDrafts({ project, open }: { project: LibraryProject; open: (id: string) => void }) {
  const list = useQuery({ queryKey: ['onboarding', project.id, 'list'], queryFn: () => api.onboardingList(project.id), retry: false });
  if (list.isPending) return <Loading lines={1} />;
  if (list.error) return <Failed error={list.error} retry={() => void list.refetch()} />;
  if (list.data.onboardings.length === 0) return null;
  return (
    <section className="stack-s" aria-labelledby="ob-drafts">
      <h3 id="ob-drafts" className="zt-sub"><Bi k="ob.drafts" vars={{ n: list.data.onboardings.length }} /></h3>
      <div className="rows">
        {list.data.onboardings.map((o) => (
          <div className="dr" key={o.onboarding_id}>
            <div className="m">
              <div className="t">{o.name || o.onboarding_id}</div>
              <div className="sub"><Bi k="ob.step" />: {o.current_step || '—'}{o.updated_at ? <> · <span className="num">{dayTime(o.updated_at)}</span></> : ''}</div>
            </div>
            <div className="act">
              <span className={`pill ${o.ready ? 'done' : 'doing'}`}>{o.ready ? 'Sẵn sàng' : 'Chưa xong'}</span>
              <button type="button" className="btn ghost sm" onClick={() => open(o.onboarding_id)} aria-label={both('ob.resumeFor', { name: o.name || o.onboarding_id })}><Bi k="ob.resume" /></button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
