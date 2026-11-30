import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import './AccountBar.css';
import { compactTokens, readingText, remainingPct, shortTime, type Level, type LimitView } from './accountBarText';
import { MultiPick, type PickOption } from './MultiPick';
import { Bi } from '../i18n/Bi';
import { both, t, tip } from '../i18n';

/**
 * The owner's Claude account bar (RT-0551, ADR 0090): one small line per account with the share left of the 5-hour and weekly
 * limits (RT-0601), when it was read, and the billing date, coloured by the hub's warning level. App.tsx renders it for the owner only, so nobody else even
 * asks for the data (the API refuses them anyway). It collapses to a pill or a dot, remembered on this device.
 */

interface ClaudeAccountView {
  /** '1', '2', '3', ...: the hub sends one row per account it knows (RT-0659), the bar shows them all. */
  account: string;
  label: string;
  plan: string | null;
  configured: boolean;
  lane: string[];
  lane_now: string[] | null;
  /** Projects the account is dedicated to (RT-0659); empty: any project of its lane. */
  projects?: string[];
  /** Projects the account works first; it still takes others when idle. */
  prefer?: string[];
  /** Models the account runs (RT-0793); haiku is always included. */
  models?: string[];
  cooldown_until: string | null;
  /** Dispatch mode (RT-0678): active takes work; paused/drain take none; reserve only urgent work. */
  mode?: { mode: 'active' | 'paused' | 'drain' | 'reserve'; until: string; reason: string };
  /** Where the shown limits come from: a real reading or the hub's estimate (RT-0678). */
  measure?: { source: 'real' | 'estimate' | 'none'; confidence: 'high' | 'medium' | 'low' | null };
  machine: string;
  reading_at: string | null;
  stale: boolean;
  /** No fresh limit reading: out of dispatch until it reports (owner 2026-11-22). */
  silent?: boolean;
  next_probe_at?: string | null;
  five_hour: LimitView | null;
  seven_day: LimitView | null;
  /** Estimated tokens still usable now; null without a reading. */
  tokens_left?: number | null;
  billing: { day: number | null; date: string | null; next_due?: string; days_left?: number; level?: Level } | null;
  level: Level;
}
interface AccountsResponse { accounts: ClaudeAccountView[] }
interface AccountPatch { label?: string; billing_day?: number | null; billing_date?: string | null; models?: string[]; plan?: string; orgs?: string[]; projects?: string[]; prefer?: string[] }
interface ProjectOption { id: string; name: string; org: string; org_name: string }
const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const MODEL_CHOICES = ['sonnet', 'opus', 'fable'] as const;
const PLAN_CHOICES = ['pro', 'max', 'ultra'] as const;
const MODEL_NAME: Record<string, string> = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus', fable: 'Fable' };
const modelsText = (models?: string[]): string => (models?.length ? models.map((m) => MODEL_NAME[m] ?? m).join(' · ') : '–');

const PATH = '/api/owner/claude-accounts';
const KEY = ['owner', 'claude-accounts'] as const;
type Mode = 'open' | 'pill';

class BarError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** The app's api client is not exported outside web/src/api.ts, so the bar keeps its own small fetcher. */
async function call<T>(method: 'GET' | 'PATCH', path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null) as { message?: string } | null;
  if (!response.ok) throw new BarError(response.status, data?.message ?? `Lỗi máy chủ (${response.status}).`);
  return data as T;
}

const VN = 'Asia/Ho_Chi_Minh';
const time = new Intl.DateTimeFormat('vi-VN', { timeZone: VN, hour: '2-digit', minute: '2-digit' });
const full = new Intl.DateTimeFormat('vi-VN', { timeZone: VN, dateStyle: 'short', timeStyle: 'short' });
const dueText = (date: string): string => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
const pct = (value: number): string => `${Math.round(value)}%`;
const nameOf = (a: ClaudeAccountView): string => a.label || `TK${a.account}`;

type IconName = 'token' | 'clock' | 'cal' | 'sync' | 'moon' | 'pause' | 'approx' | 'card';
const ICON_PATHS: Record<IconName, string> = {
  token: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 5v8m3-5.5c0-1-1.3-1.5-3-1.5s-3 .6-3 1.7 1.3 1.5 3 1.6 3 .6 3 1.7-1.3 1.7-3 1.7-3-.6-3-1.5',
  clock: 'M12 7v5l3 2M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z',
  cal: 'M7 3v3m10-3v3M4 9h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z',
  sync: 'M20 11a8 8 0 0 0-14-4M4 4v4h4M4 13a8 8 0 0 0 14 4m2 3v-4h-4',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5Z',
  pause: 'M9 5v14m6-14v14',
  approx: 'M4 9c3-3 5 3 8 0s5 3 8 0M4 16c3-3 5 3 8 0s5 3 8 0',
  card: 'M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 3h18',
};
function Icon({ name }: { name: IconName }) {
  return (
    <svg className="acct-ico" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={ICON_PATHS[name]} /></svg>
  );
}

/** One window as icon + a small bar of what is left + the number + when it resets. No words: the icon says which window. */
function Meter({ view, label }: { view: LimitView | null; label: 'acct.limit5' | 'acct.limitWeek' }) {
  const names = { label: t(label) };
  if (!view) {
    return <span className="acct-meter acct-warning" title={tip('acct.noData', names)}><span className="acct-track" /><span className="acct-num">–</span></span>;
  }
  const left = view.expired ? 100 : remainingPct(view.pct);
  const level = view.expired ? 'ok' : view.level;
  const reset = view.resets_at ? shortTime(view.resets_at).split(' ')[0] : '';
  const title = view.expired
    ? tip('acct.resetWait', names)
    : [tip('acct.left', { ...names, left, used: pct(view.pct) }), reset ? tip('acct.resetAt', { t: reset }) : '',
      view.level === 'ok' ? '' : tip(`acct.lvl.${view.level}`)].filter(Boolean).join(' - ');
  return (
    <span className={`acct-meter acct-${level}`} title={title}>
      <span className="acct-track"><span className="acct-fill" style={{ width: `${left}%` }} /></span>
      <span className="acct-num">{view.expired ? '↻' : `${left}%`}</span>
    </span>
  );
}

/** A status badge: an icon (plus an optional short value), the meaning in the tooltip. */
function Badge({ level, icon, title, children }: { level: Level; icon: IconName; title: string; children?: string }) {
  return <span className={`acct-badge acct-${level}`} title={title}><Icon name={icon} />{children}</span>;
}

function Line({ a, onOpen, active }: { a: ClaudeAccountView; onOpen: () => void; active: boolean }) {
  const due = a.billing?.next_due;
  const reading = readingText(a.reading_at, a.stale);
  return (
    <button type="button" className={`acct-line acct-${a.level}`} aria-expanded={active} onClick={onOpen}
      title={tip('acct.lineTip', { n: a.account })}>
      <span className="acct-name">{nameOf(a)}</span>
      <Meter view={a.five_hour} label="acct.limit5" />
      <Meter view={a.seven_day} label="acct.limitWeek" />
      <span className="acct-badges">
        {reading.level !== 'ok' && <Badge level={reading.level} icon="sync" title={a.reading_at ? tip('acct.oldNumbers', { t: reading.text }) : tip('acct.noReading')} />}
        {a.measure?.source === 'estimate' && <Badge level="warning" icon="approx" title={`${tip('acct.estimate')}${a.measure.confidence ? t('acct.confidence', { c: a.measure.confidence }) : ''}`} />}
        {a.silent && <Badge level="critical" icon="moon" title={`${tip('acct.silent')}${a.next_probe_at ? tip('acct.probe', { t: time.format(new Date(a.next_probe_at)) }) : ''}`} />}
        {a.mode && a.mode.mode !== 'active' && <Badge level="warning" icon="pause" title={`${tip(`acct.mode.${a.mode.mode}`)}${a.mode.until ? t('acct.until', { t: time.format(new Date(a.mode.until)) }) : ''}: ${a.mode.reason}`} />}
        {a.cooldown_until && <Badge level="critical" icon="pause" title={tip('acct.cooldown', { t: time.format(new Date(a.cooldown_until)) })} />}
      </span>
      {due
        ? <span className={`acct-bill acct-${a.billing?.level ?? 'ok'}`} title={tip('acct.due', { d: dueText(due), n: a.billing?.days_left ?? '?' })}>{dueText(due)}</span>
        : <span className="acct-bill" title={tip('acct.noDue')}>?</span>}
    </button>
  );
}

function Details({ a, onClose }: { a: ClaudeAccountView; onClose: () => void }) {
  const client = useQueryClient();
  const [label, setLabel] = useState(a.label);
  const [day, setDay] = useState(a.billing?.day ? String(a.billing.day) : '');
  const [date, setDate] = useState(a.billing?.date ?? '');
  const [models, setModels] = useState<string[]>((a.models ?? []).filter((m) => m !== 'haiku'));
  const [plan, setPlan] = useState(a.plan ?? 'max');
  const [orgs, setOrgs] = useState<string[]>(a.lane);
  const [projects, setProjects] = useState<string[]>(a.projects ?? []);
  const [prefer, setPrefer] = useState<string[]>(a.prefer ?? []);
  const known = useQuery({ queryKey: ['projects', 'all'], queryFn: () => call<ProjectOption[]>('GET', '/api/projects?all=1'), staleTime: 300_000 });
  const projectOptions: PickOption[] = (known.data ?? []).map((p) => ({ id: p.id, name: p.name }));
  const orgOptions: PickOption[] = [...new Map((known.data ?? []).map((p) => [p.org, { id: p.org, name: p.org_name || p.org }])).values()];
  const save = useMutation({
    mutationFn: (patch: AccountPatch) => call<ClaudeAccountView>('PATCH', `${PATH}/${a.account}`, patch),
    onSuccess: () => client.invalidateQueries({ queryKey: KEY }),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate({ label: label.trim(), billing_day: day ? Number(day) : null, billing_date: date || null, ...(models.length ? { models } : {}), plan,
      ...(same(orgs, a.lane) ? {} : { orgs }), ...(same(projects, a.projects ?? []) ? {} : { projects }), ...(same(prefer, a.prefer ?? []) ? {} : { prefer }) });
  };
  const toggle = (model: string) => {
    setModels((now) => (now.includes(model) ? now.filter((m) => m !== model) : [...now, model]));
  };
  // A dedicated account (accounts 3 and 4, RT-0659) works only its projects; one without any lane takes what is left.
  const lane = a.projects?.length ? <Bi k="acct.onlyProjects" vars={{ p: a.projects.join(', ') }} />
    : a.prefer?.length ? <Bi k="acct.prefersFirst" vars={{ p: a.prefer.join(', ') }} />
    : a.lane.length === 0 ? <Bi k="acct.anyOrgLeftover" /> : a.lane_now === null ? <Bi k="acct.anyOrg" /> : a.lane_now.join(', ');
  return (
    <form className="acct-details" onSubmit={submit} aria-label={both('acct.details', { name: nameOf(a) })}>
      <dl>
        <dt><Bi k="acct.plan" /></dt><dd>{a.plan ?? '–'}{a.configured ? '' : <Bi k="acct.noRoutine" />}</dd>
        <dt><Bi k="acct.models" /></dt><dd>{modelsText(a.models)}</dd>
        {a.configured && <><dt><Bi k="acct.working" /></dt><dd>{lane}</dd></>}
        <dt><Bi k="acct.machine" /></dt><dd>{a.machine || '–'}</dd>
        <dt><Bi k="acct.read" /></dt><dd className={a.stale ? 'acct-stale' : undefined}>{a.reading_at ? full.format(new Date(a.reading_at)) : <Bi k="acct.none" />}</dd>
        {a.seven_day?.resets_at && <><dt><Bi k="acct.weekReset" /></dt><dd>{full.format(new Date(a.seven_day.resets_at))}</dd></>}
      </dl>
      <label><Bi k="acct.label" /><input value={label} maxLength={40} placeholder={`TK${a.account}`} onChange={(e) => setLabel(e.target.value)} /></label>
      <fieldset className="acct-models">
        <legend><Bi k="acct.modelsRun" /></legend>
        <div className="acct-row">
          {MODEL_CHOICES.map((m) => (
            <label key={m} className="acct-check"><input type="checkbox" checked={models.includes(m)} onChange={() => toggle(m)} />{MODEL_NAME[m]}</label>
          ))}
          <label><Bi k="acct.plan" />
            <select value={plan} onChange={(e) => setPlan(e.target.value)}>
              {PLAN_CHOICES.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </label>
        </div>
      </fieldset>
      <MultiPick label={<Bi k="acct.prefer" />} options={projectOptions} value={prefer} onChange={setPrefer} empty={t('acct.pickNone')} />
      <MultiPick label={<Bi k="acct.projects" />} options={projectOptions} value={projects} onChange={setProjects} empty={t('acct.pickNotDedicated')} />
      <MultiPick label={<Bi k="acct.orgs" />} options={orgOptions} value={orgs} onChange={setOrgs} empty={t('acct.pickAllOrgs')} />
      <div className="acct-row">
        <label><Bi k="acct.billDay" /><input type="number" min={1} max={31} inputMode="numeric" value={day} onChange={(e) => setDay(e.target.value)} /></label>
        <label><Bi k="acct.billDate" /><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
      </div>
      {save.error && <p className="acct-error" role="alert">{save.error.message}</p>}
      <div className="acct-row acct-actions">
        <button type="submit" className="btn sm" disabled={save.isPending}><Bi k={save.isPending ? 'btn.saving' : 'btn.save'} /></button>
        <button type="button" className="btn ghost sm" onClick={onClose}><Bi k="btn.close" /></button>
      </div>
    </form>
  );
}

export function AccountBar() {
  const [mode, setModeState] = useState<Mode>('pill');
  const [open, setOpen] = useState<string | null>(null);
  const query = useQuery({
    queryKey: KEY, queryFn: () => call<AccountsResponse>('GET', PATH),
    refetchInterval: 120_000, refetchOnWindowFocus: true, staleTime: 60_000,
    retry: (count, error) => !(error instanceof BarError && error.status < 500) && count < 1,
  });
  const setMode = (next: Mode) => {
    setModeState(next);
    setOpen(null);
  };
  // Open only while in use: a press outside the bar folds it back into the pill (owner 2026-11-22).
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (mode !== 'open') return undefined;
    const onPress = (event: PointerEvent): void => {
      if (barRef.current && event.target instanceof Node && !barRef.current.contains(event.target)) { setModeState('pill'); setOpen(null); }
    };
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') { setModeState('pill'); setOpen(null); } };
    document.addEventListener('pointerdown', onPress);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onPress); document.removeEventListener('keydown', onKey); };
  }, [mode]);
  // Refused (a capture session's test account, or a role change since sign-in): this person has no bar.
  if (query.error instanceof BarError && (query.error.status === 401 || query.error.status === 403)) return null;
  const accounts = query.data?.accounts ?? [];
  const order: Record<Level, number> = { ok: 0, warning: 1, critical: 2 };
  const worst = accounts.reduce<Level>((w, a) => (order[a.level] > order[w] ? a.level : w), query.error ? 'warning' : 'ok');

  if (mode === 'pill') {
    const tokens = accounts.map((a) => a.tokens_left).filter((v): v is number => typeof v === 'number');
    const total = tokens.reduce((sum, v) => sum + v, 0);
    const text = tokens.length ? compactTokens(total) : '?';
    const hint = tokens.length ? tip('acct.tokensLeft', { n: total.toLocaleString('en-US') }) : tip('acct.noTokens');
    return (
      <div className="acct-bar acct-pill-wrap" role="region" aria-label={both('acct.region')}>
        <button type="button" className={`acct-pill acct-${worst}`} onClick={() => setMode('open')} title={`${hint}. ${tip('acct.openBar')}`}
          aria-label={`${both('acct.openBar')}. ${hint}`}>
          <Icon name="token" />{text}
        </button>
      </div>
    );
  }
  const active = accounts.find((a) => a.account === open);
  return (
    <div className="acct-bar" ref={barRef} role="region" aria-label={both('acct.region')}>
      {active && <Details key={active.account} a={active} onClose={() => setOpen(null)} />}
      <div className="acct-lines">
        {accounts.length > 0 && (
          <div className="acct-head" aria-hidden="true">
            <span />
            <span title={tip('acct.limit5')}><Icon name="clock" /><Bi k="acct.h5" /></span>
            <span title={tip('acct.limitWeek')}><Icon name="cal" /><Bi k="acct.week" /></span>
            <span title={tip('acct.status')}><Icon name="sync" /></span>
            <span title={tip('acct.billing')}><Icon name="card" /></span>
          </div>
        )}
        {query.isPending && <span className="acct-part"><Bi k="acct.loading" /></span>}
        {query.error && <span className="acct-part acct-warning" role="status"><Bi k="acct.failed" /> {query.error.message}</span>}
        {accounts.map((a) => <Line key={a.account} a={a} active={open === a.account} onOpen={() => setOpen(open === a.account ? null : a.account)} />)}
      </div>
    </div>
  );
}
