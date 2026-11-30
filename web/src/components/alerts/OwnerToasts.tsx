import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type OwnerAlert } from '../../api';
import { Icon } from '../Icon';
import { playAlertTone } from './alertSound';
import { MAX_VISIBLE, dropSettled, readExpanded, saveExpanded, sortAlerts, splitNotices } from './notices';
import './OwnerToasts.css';
import { Bi } from '../../i18n/Bi';

/**
 * The owner's notices (RT-0866, ADR 0117; compact since RT-1311): only what the owner really needs, one line each with
 * the runbook's "what to do" in the tooltip. An info/done notice hides itself after a few seconds; one that asks the
 * owner to act stays until its matter is handled (the web drops it by itself once the API no longer lists it as open)
 * or until closed, and a high-risk one also plays a short tone. Three rows show; the rest sit behind a "+N" button.
 */
export const OWNER_ALERTS_KEY = ['owner-alerts'] as const;
const OPEN_KEY = ['owner-alerts', 'open'] as const;
const INFO_MS = 10_000;
const KEEP = 12;

const TIER_ICON = { high: 'flame', owner: 'bell', info: 'checkCircle' } as const;

export function OwnerToasts() {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: OWNER_ALERTS_KEY, queryFn: api.ownerAlerts,
    refetchInterval: 60_000, refetchOnWindowFocus: true, staleTime: 30_000,
  });
  const open = useQuery({ queryKey: OPEN_KEY, queryFn: api.ownerAlertsOpen, refetchInterval: 60_000, refetchOnWindowFocus: true, staleTime: 30_000 });
  const [shown, setShown] = useState<OwnerAlert[]>([]);
  const [expanded, setExpanded] = useState(readExpanded);
  const known = useRef(new Set<number>());

  useEffect(() => {
    const fresh = (query.data ?? []).filter((alert) => !known.current.has(alert.id));
    if (fresh.length === 0) return;
    for (const alert of fresh) known.current.add(alert.id);
    // Marked seen as soon as they are on screen: a reload or a second tab never shows them again.
    void api.ownerAlertsSeen(fresh.map((alert) => alert.id)).catch((error: unknown) => console.warn('owner alerts: cannot mark seen', error));
    if (fresh.some((alert) => alert.tier === 'high')) playAlertTone();
    setShown((now) => sortAlerts([...fresh, ...now]).slice(0, KEEP));
  }, [query.data]);

  // The matter was handled or the condition cleared elsewhere: its notice leaves the screen on its own.
  useEffect(() => {
    if (!open.data) return;
    const ids = new Set(open.data);
    setShown((now) => { const next = dropSettled(now, ids); return next.length === now.length ? now : next; });
  }, [open.data]);

  const close = (id: number) => {
    setShown((now) => now.filter((alert) => alert.id !== id));
    void client.invalidateQueries({ queryKey: OWNER_ALERTS_KEY });
  };
  const toggle = () => { setExpanded((now) => { saveExpanded(!now); return !now; }); };

  return <NoticeStack alerts={shown} expanded={expanded} onToggle={toggle} onClose={close} />;
}

/** The drawn list: presentational, so the collapse rule is testable without the network. */
export function NoticeStack({ alerts, expanded, onToggle, onClose }: { alerts: OwnerAlert[]; expanded: boolean; onToggle: () => void; onClose: (id: number) => void }) {
  if (alerts.length === 0) return null;
  const { visible, hidden } = splitNotices(alerts, expanded);
  return (
    <div className="owner-toasts" role="region" aria-label="Cảnh báo cho anh">
      {visible.map((alert) => <AlertToast key={alert.id} alert={alert} onClose={() => onClose(alert.id)} />)}
      {alerts.length > MAX_VISIBLE && (
        <button type="button" className="owner-toasts-more" aria-expanded={expanded} onClick={onToggle}>
          {expanded ? <Bi k="alert.less" /> : <>+{hidden} <Bi k="alert.more" /></>}
        </button>
      )}
    </div>
  );
}

function AlertToast({ alert, onClose }: { alert: OwnerAlert; onClose: () => void }) {
  const sticky = alert.tier !== 'info';
  useEffect(() => {
    if (sticky) return undefined;
    const timer = window.setTimeout(onClose, INFO_MS);
    return () => window.clearTimeout(timer);
  }, [sticky, onClose]);
  return (
    <div className={`owner-toast tier-${alert.tier}`} role={alert.tier === 'high' ? 'alert' : 'status'} title={alert.body}>
      <span className="owner-toast-mark"><Icon name={TIER_ICON[alert.tier]} size={14} /></span>
      <span className="owner-toast-title">{alert.title}</span>
      {alert.request_id > 0 && <Link to={`/r/${alert.request_id}`} onClick={onClose}>{alert.phase === 'action' ? <Bi k="alert.act" /> : <Bi k="alert.view" />}</Link>}
      <button type="button" className="owner-toast-close" aria-label="Đóng" onClick={onClose}><Icon name="close" size={12} /></button>
    </div>
  );
}
