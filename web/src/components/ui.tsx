import { cloneElement, createContext, isValidElement, useCallback, useContext, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import {
  STAGES, STAGE_LABELS, STATE_INFO, progressOf,
  type Priority, type RequestType, type State, type Status, type WaitingOn,
} from '@shared';
import { Icon, PRIORITY_ICON, STATE_ICON, TYPE_ICON } from './Icon';
import { ApiError, api } from '../api';
import { Bi } from '../i18n/Bi';
import { t, tip, tVi, type Key } from '../i18n';

export const vnd = (value: number | null | undefined): string =>
  value === null || value === undefined ? '—' : `${Math.round(value).toLocaleString('vi-VN')} ₫`;
export const hours = (value: number | null | undefined): string =>
  value === null || value === undefined ? '—' : `${value.toLocaleString('vi-VN', { maximumFractionDigits: 2 })} giờ`;

const DATE = new Intl.DateTimeFormat('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Asia/Ho_Chi_Minh' });
const DATE_TIME = new Intl.DateTimeFormat('vi-VN', {
  day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh',
});
export const day = (iso: string | null | undefined): string => (iso ? DATE.format(new Date(iso)) : '—');
export const dayTime = (iso: string | null | undefined): string => (iso ? DATE_TIME.format(new Date(iso)) : '—');
/** How long ago, in short English (RT-0996: the screen reads English; the exact date stays in dd/mm/yyyy). */
export function ago(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h ago`;
  if (minutes < 60 * 24 * 14) return `${Math.round(minutes / 1440)} d ago`;
  return day(iso);
}
export const fileSize = (bytes: number): string =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
export const monthLabel = (month: string): string => `Tháng ${Number(month.slice(5))}/${month.slice(0, 4)}`;
export const errorText = (error: unknown): string =>
  error instanceof ApiError ? error.message : 'Có lỗi ngoài dự kiến. Thử lại sau ít phút.';

/**
 * The tooltip and spoken label of a state: stage first, then the state and who acts next. English first, then the
 * Vietnamese label and hint (RT-0996).
 */
export function stateText(state: State): string {
  const { stage, label, hint } = STATE_INFO[state];
  return `${t(`stage.${stage}`)} (${STAGES.indexOf(stage) + 1}/${STAGES.length}) · ${t(`state.${state}`)} · ${STAGE_LABELS[stage]} · ${label}: ${hint}`;
}
interface StatusPillProps { status: Status; waitingOn?: WaitingOn | ''; iconOnly?: boolean }
/**
 * The two-part status (ADR 0013): four ticks show how far the request has come, the icon and word say its state, the
 * colour says whose move it is. The tooltip and the accessible label spell out all three.
 */
export function StatusPill({ status, waitingOn = '', iconOnly = false }: StatusPillProps) {
  const { stage, state } = progressOf(status, waitingOn);
  const info = STATE_INFO[state];
  const reached = STAGES.indexOf(stage) + 1;
  const text = stateText(state);
  return (
    <span className={`pill st-${state} by-${info.actor}${iconOnly ? ' icon-only' : ''}`} role="img" data-tip={text} aria-label={text}>
      <span className="stage-ticks" aria-hidden="true">{STAGES.map((s, i) => <i key={s} className={i < reached ? 'on' : ''} />)}</span>
      <Icon name={STATE_ICON[state]} size={14} />
      {!iconOnly && <><span className="pill-full" aria-hidden="true"><Bi k={`state.${state}`} /></span><span className="pill-short" aria-hidden="true"><Bi k={`stateShort.${state}`} /></span></>}
    </span>
  );
}
/** "Type: Bug report · Loại: Báo lỗi": the tooltip and spoken name of an icon that has no visible label. */
const metaTip = (wrap: 'meta.type' | 'meta.priority', inner: Key): string =>
  `${t(wrap, { name: t(inner) })} · ${tVi(wrap, { name: tVi(inner) })}`;
export const TypeIcon = ({ type, withLabel = false }: { type: RequestType; withLabel?: boolean }) => (
  <span className="meta" role="img" data-tip={metaTip('meta.type', `type.${type}`)} aria-label={metaTip('meta.type', `type.${type}`)}>
    <Icon name={TYPE_ICON[type]} size={16} />{withLabel && <span aria-hidden="true"><Bi k={`type.${type}`} /></span>}
  </span>
);
export const PriorityIcon = ({ priority, withLabel = false }: { priority: Priority; withLabel?: boolean }) => (
  <span className={`meta prio ${priority}`} role="img" data-tip={metaTip('meta.priority', `prio.${priority}`)} aria-label={metaTip('meta.priority', `prio.${priority}`)}>
    <Icon name={PRIORITY_ICON[priority]} size={16} />{withLabel && <span aria-hidden="true"><Bi k={`prio.${priority}`} /></span>}
  </span>
);
/** Task progress as a small ring with the count beside it; the tooltip spells it out. */
export function TaskRing({ done, total }: { done: number; total: number }) {
  if (total === 0) return <span className="meta muted" role="img" data-tip={tip('meta.noTasks')} aria-label={tip('meta.noTasks')}>—</span>;
  const share = done / total;
  const label = tip('meta.tasks', { done, total });
  return (
    <span className={`ring-wrap${share === 1 ? ' full' : ''}`} role="img" data-tip={label} aria-label={label}>
      <svg className="ring" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8" /><circle cx="10" cy="10" r="8" pathLength={100} strokeDasharray={`${share * 100} 100`} /></svg>
      <span className="num" aria-hidden="true">{done}/{total}</span>
    </span>
  );
}

/** A Hội An silk lantern: ribbed body, brass caps and a tassel. The brand mark, empty states and the stepper share it. */
export function Lantern({ size = 36, className = '' }: { size?: number; className?: string }) {
  const silk = `silk-${useId().replace(/:/g, '')}`;
  return (
    <svg className={`lantern ${className}`.trim()} width={size} height={size * 1.25} viewBox="0 0 40 50" aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id={silk} cx="50%" cy="45%" r="60%">
          <stop offset="0" stopColor="var(--gold-light)" /><stop offset="0.55" stopColor="var(--color-accent)" /><stop offset="1" stopColor="var(--color-brand)" />
        </radialGradient>
      </defs>
      <path d="M20 1v4" stroke="var(--color-accent-text)" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="13" y="5" width="14" height="4" rx="1.5" fill="var(--color-accent-text)" />
      <path d="M14 9C4 13 4 33 14 37h12c10-4 10-24 0-28H14Z" fill={`url(#${silk})`} />
      <path d="M20 9v28M15 9.6c-4 5-4 22 0 26.8M25 9.6c4 5 4 22 0 26.8" stroke="var(--color-brand)" strokeOpacity="0.45" strokeWidth="1" fill="none" />
      <rect x="14" y="37" width="12" height="3.5" rx="1.5" fill="var(--color-accent-text)" />
      <path d="M20 40.5v8M18 42.5v5M22 42.5v5" stroke="var(--color-brand)" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

/** Empty state: one unlit lantern, a headline and a next step. */
export function Empty({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="empty">
      <Lantern size={40} className="dim" />
      <h3>{title}</h3>
      {children}
    </div>
  );
}

/** Hues spread evenly and far from the status colours' exact tones; lightness and chroma come from the theme. */
const PROJECT_HUES = [265, 175, 25, 320, 215, 95, 350, 140];
/** One colour per project, the same everywhere: by its place in the project list, or by its id when it is not listed. */
export function useProjectHue(): (projectId: string) => number {
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api.projects(), staleTime: 5 * 60_000 });
  return (projectId) => {
    const index = (projects.data ?? []).findIndex((project) => project.id === projectId);
    const slot = index >= 0 ? index : [...projectId].reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
    return PROJECT_HUES[slot % PROJECT_HUES.length]!;
  };
}
/** Projects are usually named after their organisation ("Acme Spa"), so the list drops that prefix and keeps the part that differs. */
export const projectShort = (name: string, orgName?: string): string => {
  if (!orgName) return name;
  const prefix = `${orgName.toLowerCase()} `;
  return name.toLowerCase().startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : name;
};
export const ProjectTag = ({ name, hue, short = false, orgName }: { name: string; hue: number; short?: boolean; orgName?: string }) => (
  <span className="proj" style={{ '--hue': hue } as CSSProperties} data-tip={short ? tip('meta.project', { name }) : undefined}>{short ? projectShort(name, orgName) : name}</span>
);

const LABELLABLE = new Set(['input', 'textarea', 'select']);
/**
 * A labelled form field. A single input, textarea or select child is tied to the label, the hint and the error
 * (WCAG 1.3.1, 3.3.1): screen readers announce all three and a click on the label focuses the control.
 */
export function Field(props: {
  label: ReactNode; required?: boolean; optional?: boolean; hint?: ReactNode; error?: string; children: ReactNode; count?: string;
}) {
  const base = `f-${useId().replace(/:/g, '')}`;
  const child = props.children;
  const tie = isValidElement<Record<string, unknown>>(child) && typeof child.type === 'string' && LABELLABLE.has(child.type);
  const controlId = tie ? (child.props.id as string | undefined) ?? base : undefined;
  const described = [props.hint ? `${base}-hint` : '', props.error ? `${base}-err` : ''].filter(Boolean).join(' ') || undefined;
  const control = tie
    ? cloneElement(child, { id: controlId, 'aria-describedby': described, 'aria-invalid': props.error ? true : undefined })
    : child;
  return (
    <div className={`field${props.error ? ' invalid' : ''}`}>
      <label htmlFor={controlId}>
        {props.label}
        {props.required && <span className="req" aria-label={tip('ui.required')}>*</span>}
        {props.optional && <span className="opt"><Bi k="ui.optional" /></span>}
      </label>
      {props.hint && <div className="hint" id={`${base}-hint`}>{props.hint}</div>}
      {control}
      <div className="spread">
        <span className="err" role="alert" id={`${base}-err`}>{props.error}</span>
        {props.count && <span className="count num">{props.count}</span>}
      </div>
    </div>
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
export function Dialog(props: { title: ReactNode; onClose: () => void; children: ReactNode; footer: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = `dlg-${useId().replace(/:/g, '')}`;
  const close = useRef(props.onClose);
  close.current = props.onClose;
  // Runs once per opening: focus moves in, Tab stays inside, Esc closes, and focus returns to what opened the dialog.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { close.current(); return; }
      if (event.key !== 'Tab' || !ref.current) return;
      const items = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (!ref.current.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    ref.current?.querySelector<HTMLElement>('textarea, input, select, button')?.focus();
    return () => { document.removeEventListener('keydown', onKey); opener?.focus(); };
  }, []);
  // Portalled to <body> so no stacking context of the page (a sticky side panel, the floating tab bar) can cover it.
  return createPortal(
    <div className="backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref}>
        <div className="dialog-head"><h2 id={titleId}>{props.title}</h2></div>
        <div className="dialog-body">{props.children}</div>
        <div className="dialog-foot">{props.footer}</div>
      </div>
    </div>,
    document.body,
  );
}

interface Toast { id: number; text: string; bad: boolean }
/** A toast with one button and a visible countdown, used for changes that can be taken back (RT-0366 L2). */
export interface ActionToast {
  text: string; label: string; onAction: () => void; ms: number;
  /** Hovering or focusing the toast stops the clock; leaving it carries on. */
  onPause?: () => void; onResume?: () => void;
}
const ToastContext = createContext<(text: string, bad?: boolean) => void>(() => undefined);
const ActionToastContext = createContext<(toast: ActionToast) => () => void>(() => () => undefined);
export const useToast = () => useContext(ToastContext);
/** Shows an action toast and returns a function that removes it. */
export const useActionToast = () => useContext(ActionToastContext);

function CountdownToast({ toast, onAction }: { toast: ActionToast; onAction: () => void }) {
  const [left, setLeft] = useState(Math.ceil(toast.ms / 1000));
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused) return undefined;
    const timer = window.setInterval(() => setLeft((n) => Math.max(0, n - 1)), 1000);
    return () => window.clearInterval(timer);
  }, [paused]);
  const hold = () => { setPaused(true); toast.onPause?.(); };
  const release = () => { setPaused(false); toast.onResume?.(); };
  return (
    <div className="toast with-action" onMouseEnter={hold} onMouseLeave={release} onFocus={hold} onBlur={release}>
      <span>{toast.text}</span>
      <button type="button" className="toast-action" onClick={onAction}>
        {toast.label} <span className="num" aria-hidden="true">({left}s)</span>
      </button>
    </div>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [actions, setActions] = useState<Array<ActionToast & { id: number }>>([]);
  const push = useCallback((text: string, bad = false) => {
    const id = Date.now() + Math.random();
    setToasts((list) => [...list, { id, text, bad }]);
    window.setTimeout(() => setToasts((list) => list.filter((toast) => toast.id !== id)), bad ? 7000 : 3500);
  }, []);
  const pushAction = useCallback((toast: ActionToast) => {
    const id = Date.now() + Math.random();
    const remove = () => setActions((list) => list.filter((item) => item.id !== id));
    setActions((list) => [...list, { ...toast, id }]);
    return remove;
  }, []);
  return (
    <ToastContext.Provider value={push}>
      <ActionToastContext.Provider value={pushAction}>
        {children}
        <div className="toasts" aria-live="polite">
          {toasts.map((toast) => <div key={toast.id} className={`toast${toast.bad ? ' bad' : ''}`}>{toast.text}</div>)}
          {actions.map((toast) => (
            <CountdownToast key={toast.id} toast={toast} onAction={() => { setActions((list) => list.filter((item) => item.id !== toast.id)); toast.onAction(); }} />
          ))}
        </div>
      </ActionToastContext.Provider>
    </ToastContext.Provider>
  );
}

export function Loading({ lines = 4 }: { lines?: number }) {
  return (
    <div className="card"><div className="card-body stack-s" aria-busy="true" aria-label={tip('ui.loading')}>
      {Array.from({ length: lines }, (_, i) => <div key={i} className="skeleton" style={{ width: `${90 - i * 12}%` }} />)}
    </div></div>
  );
}

export function Failed({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <div className="banner danger" role="alert">
      <h3><Bi k="ui.loadFailed" /></h3>
      <p>{errorText(error)}</p>
      {retry && <button className="btn sm mt-3" onClick={retry}><Bi k="btn.retry" /></button>}
    </div>
  );
}
