import { useQuery } from '@tanstack/react-query';
import './accountBars.css';

/**
 * F5 usage and limits panel (RT-1539): per account, the 5-hour and weekly bars, when each window resets and, when the
 * recent burn is known, in how many hours the window fills. Read-only; the data is the owner's claude-accounts read model.
 * Colour levels match the statusline: under 50 % ok, 50-79 % warning, 80 % and over critical.
 */
import './accountBars.css';

export type BarLevel = 'ok' | 'warning' | 'critical';
export interface BarWindow { pct: number; resets_at: string | null; expired: boolean; level?: string }
export interface BarAccount {
  account: string;
  label: string;
  plan: string | null;
  measure?: { source: 'real' | 'estimate' | 'none' };
  five_hour: BarWindow | null;
  seven_day: BarWindow | null;
  /** Recent burn in percentage points per hour; null without usage data. */
  burn?: { five_per_hour: number; week_per_hour: number } | null;
}

export const WARN_PCT = 50;
export const CRITICAL_PCT = 80;

export function barLevel(pct: number): BarLevel {
  return pct >= CRITICAL_PCT ? 'critical' : pct >= WARN_PCT ? 'warning' : 'ok';
}

/** Hours until a window is full at the given burn (points per hour); null without a reading or a positive burn. */
export function hoursToFull(pct: number | null, perHour: number | null | undefined): number | null {
  if (pct === null || !perHour || perHour <= 0) return null;
  return Math.round((Math.max(0, 100 - pct) / perHour) * 10) / 10;
}

const VN = 'Asia/Ho_Chi_Minh';
const stamp = new Intl.DateTimeFormat('vi-VN', { timeZone: VN, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const nameOf = (a: BarAccount): string => a.label || `TK${a.account}`;

function Row({ id, name, view, perHour }: { id: '5h' | '7d'; name: string; view: BarWindow | null; perHour: number | null | undefined }) {
  if (!view) {
    return <div className="ubar-row"><span className="ubar-name">{name}</span><span className="ubar-note" data-testid={`nodata-${id}`}>no reading</span></div>;
  }
  if (view.expired) {
    return <div className="ubar-row"><span className="ubar-name">{name}</span><span className="ubar-note" data-testid={`expired-${id}`}>reset, waiting for a new reading</span></div>;
  }
  const used = Math.min(100, Math.max(0, view.pct));
  const hours = hoursToFull(view.pct, perHour);
  return (
    <div className="ubar-row">
      <span className="ubar-name">{name}</span>
      <span className={`ubar ubar-${barLevel(view.pct)}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(used)} aria-label={`${name} used`}>
        <span className="ubar-fill" style={{ width: `${used}%` }} />
      </span>
      <span className="ubar-num">{Math.round(view.pct)}%</span>
      <span className="ubar-note" data-testid={`reset-${id}`}>{view.resets_at ? `resets ${stamp.format(new Date(view.resets_at))}` : 'reset time unknown'}</span>
      {hours !== null && <span className="ubar-note" data-testid={`projection-${id}`}>full in about {hours} h at the current burn</span>}
    </div>
  );
}

export function AccountBars({ accounts }: { accounts: BarAccount[]; now?: number }) {
  if (!accounts.length) return null;
  return (
    <section className="card" aria-label="Claude account usage">
      {accounts.map((a) => (
        <div className="ubar-account" key={a.account}>
          <h3>{nameOf(a)}{a.plan ? <small> {a.plan}</small> : null}{a.measure?.source === 'estimate' ? <small> estimate</small> : null}</h3>
          <Row id="5h" name="5h" view={a.five_hour} perHour={a.burn?.five_per_hour} />
          <Row id="7d" name="7d" view={a.seven_day} perHour={a.burn?.week_per_hour} />
        </div>
      ))}
    </section>
  );
}

interface PanelResponse { accounts: BarAccount[]; orca_f5?: boolean }

/** Owner-only container: renders nothing unless the hub says the F5 flag is on (setting orca_f5_enabled). */
export function AccountBarsPanel() {
  const q = useQuery({
    queryKey: ['owner', 'claude-accounts', 'f5'],
    queryFn: async (): Promise<PanelResponse> => {
      const response = await fetch('/api/owner/claude-accounts', { headers: { accept: 'application/json' } });
      if (!response.ok) throw new Error(`Claude accounts failed (${response.status})`);
      return response.json() as Promise<PanelResponse>;
    },
    refetchInterval: 60_000,
  });
  if (q.error) return <p className="muted" role="alert">{q.error.message}</p>;
  if (!q.data?.orca_f5) return null;
  return <AccountBars accounts={q.data.accounts} />;
}
