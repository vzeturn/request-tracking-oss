import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import type { Priority, WaitingOn } from '@shared';
import { api, type TodayItem, type TodayView } from '../../api';
import { AiMark } from '../../components/AiMark';
import { Icon } from '../../components/Icon';
import { PriorityIcon, StatusPill, errorText, useProjectHue, useToast } from '../../components/ui';
import { TodayFlow } from './TodayFlow';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

const KEY = ['today'] as const;

/**
 * "Hôm nay" (RT-0518 A2), owner only: up to five open requests that most need the owner today, in the order the AI
 * proposed (or the hub's rule order when the AI is off), each with "Vì sao?", "Sửa" (move up or down) and "Bỏ"
 * (drop it from today's box). Moves and dismissals are kept on the hub for the day.
 */
export function TodayBox() {
  const client = useQueryClient();
  const toast = useToast();
  const query = useQuery({ queryKey: KEY, queryFn: api.today, staleTime: 60_000 });
  const done = (view: TodayView) => client.setQueryData(KEY, view);
  const failed = (error: unknown) => toast(errorText(error), true);
  const list = useRef<HTMLOListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const edit = useMutation({
    mutationFn: (v: { code: string; action: 'up' | 'down' | 'dismiss'; index: number }) => api.editToday(v.code, v.action),
    onSuccess: (next, v) => {
      done(next);
      if (v.action !== 'dismiss') return;
      // The dismissed row is gone: focus the row that took its place (or the last one), else the box heading.
      requestAnimationFrame(() => {
        const rows = list.current?.querySelectorAll<HTMLButtonElement>('.today-item .today-why-btn') ?? [];
        const target = rows[Math.min(v.index, rows.length - 1)];
        if (target) target.focus();
        else heading.current?.focus();
      });
    },
    onError: failed,
  });
  const refresh = useMutation({ mutationFn: api.refreshToday, onSuccess: done, onError: failed });
  const view = query.data;
  if (query.isPending) return <section className="card today" aria-label={both('today.title')} aria-busy="true"><p className="muted small"><Bi k="today.picking" /></p></section>;
  if (query.error || !view) {
    return (
      <section className="card today" aria-label={both('today.title')}>
        <p className="muted small"><Bi k="today.failed" /> {errorText(query.error)} <button type="button" className="btn sm ghost" onClick={() => void query.refetch()}><Bi k="btn.retry" /></button></p>
      </section>
    );
  }
  const busy = edit.isPending || refresh.isPending;
  return (
    <section className="card today" aria-labelledby="today-title" data-testid="today-box">
      <div className="today-head">
        <h2 id="today-title" ref={heading} tabIndex={-1}><Icon name="sparkle" size={16} /><Bi k="today.title" /></h2>
        <span className="muted small today-source">
          {view.source === 'ai' ? <><Bi k="today.byAi" /> <AiMark /> <Bi k="today.byAiTail" /></> : <Bi k="today.byRule" />}
          {view.note && view.source === 'rule' ? ` · ${view.note}` : ''}
        </span>
        <button
          type="button" className="btn sm" disabled={busy || view.refreshes_left === 0} onClick={() => refresh.mutate()}
          data-tip={view.refreshes_left === 0 ? 'Đã hết 3 lần làm mới hôm nay' : `Sắp xếp lại; còn ${view.refreshes_left} lần hôm nay`}
        >
          {refresh.isPending ? <Bi k="today.refreshing" /> : <Bi k="btn.refresh" />}
        </button>
      </div>
      {view.items.length === 0 ? (
        <p className="muted small today-empty"><Bi k="today.empty" /></p>
      ) : (
        <ol className="today-list" ref={list}>
          {view.items.map((item, index) => (
            <TodayRow
              key={item.id} item={item} first={index === 0} last={index === view.items.length - 1} busy={busy}
              onEdit={(action) => edit.mutate({ code: item.code, action, index })}
            />
          ))}
        </ol>
      )}
      <TodayFlow />
    </section>
  );
}

function TodayRow({ item, first, last, busy, onEdit }: {
  item: TodayItem; first: boolean; last: boolean; busy: boolean; onEdit: (action: 'up' | 'down' | 'dismiss') => void;
}) {
  const hueOf = useProjectHue();
  const [why, setWhy] = useState(false);
  const [editing, setEditing] = useState(false);
  return (
    <li className="today-item" style={{ '--hue': hueOf(item.project_id) } as CSSProperties} data-testid="today-item">
      <div className="today-main">
        <Link to={`/r/${item.id}`} className="today-link">
          <span className="code num">{item.code}</span>
          <span className="today-title">{item.title}</span>
        </Link>
        <span className="today-meta">
          <PriorityIcon priority={item.priority as Priority} />
          <StatusPill status={item.status} waitingOn={item.waiting_on as WaitingOn | ''} />
        </span>
      </div>
      <p className="today-reason small" title={item.reason}>{item.by === 'ai' && <AiMark />} {item.reason}</p>
      <div className="today-actions">
        <button type="button" className="btn sm ghost today-why-btn" aria-expanded={why} aria-label={`Vì sao? (${item.code})`} onClick={() => setWhy(!why)}><Bi k="chip.why" /></button>
        <button
          type="button" className="btn sm ghost" aria-expanded={editing} aria-label={both('aria.editCode', { code: item.code })}
          onClick={() => setEditing(!editing)}
        >
          <Bi k="today.edit" />
        </button>
        {editing && (
          <>
            <button type="button" className="btn sm" disabled={busy || first} onClick={() => onEdit('up')} aria-label={both('aria.moveUp', { code: item.code })}><Icon name="arrowUp" size={14} /><Bi k="today.up" /></button>
            <button type="button" className="btn sm" disabled={busy || last} onClick={() => onEdit('down')} aria-label={both('aria.moveDown', { code: item.code })}><Icon name="arrowDown" size={14} /><Bi k="today.down" /></button>
          </>
        )}
        <button type="button" className="btn sm ghost" disabled={busy} aria-label={both('aria.dropCode', { code: item.code })} onClick={() => onEdit('dismiss')}><Bi k="today.drop" /></button>
      </div>
      {why && (
        <div className="today-why small" data-testid="today-why">
          <p><b><Bi k="today.reason" /></b> {item.reason}</p>
          <p><b><Bi k="today.facts" /></b> {item.facts.length ? item.facts.join(' · ') : 'không có dấu hiệu đặc biệt, chỉ là yêu cầu đang mở'}.</p>
          <p className="muted">{item.by === 'ai' ? 'AI chỉ sắp xếp trong danh sách hub chọn theo quy tắc; không thêm yêu cầu nào.' : 'Hub chọn theo quy tắc: lượt của bạn, mức ưu tiên, hạn hẹn, gỡ chặn và thời gian chưa cập nhật.'}</p>
        </div>
      )}
    </li>
  );
}
