import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { RequestDetail } from '@shared';
import { api, type ForecastDto } from '../../api';
import { useMe } from '../../App';
import { Bi } from '../../i18n/Bi';

/** "25/11" from a YYYY-MM-DD day. */
const ddmm = (date: string): string => `${date.slice(8, 10)}/${date.slice(5, 7)}`;

const POOL: Record<string, string> = {
  'project:true': 'cùng dự án và cùng loại',
  'all:true': 'cùng loại ở mọi dự án (dự án này chưa đủ mẫu)',
  'all:false': 'ở mọi dự án và mọi loại (chưa đủ mẫu cùng loại)',
};

const hiddenKey = (email: string, id: number): string => `rt.forecast.hidden.${email}.${id}`;
function readHidden(key: string): boolean {
  try { return window.localStorage.getItem(key) === '1'; } catch { return false; /* storage blocked: the forecast shows */ }
}

function why(f: ForecastDto): string {
  const pool = POOL[`${f.basis}:${f.by_type}`] ?? '';
  const elapsed = f.elapsed_days > 0
    ? ` Yêu cầu này đã chạy ${f.elapsed_days.toLocaleString('vi-VN')} ngày, nên chỉ tính các yêu cầu mất ít nhất ngần ấy thời gian và phần còn lại của chúng.`
    : '';
  const count = f.sample_size === null ? 'các' : String(f.sample_size);
  return `Dựa trên ${count} yêu cầu ${pool} đã bàn giao trong ${f.window_days} ngày qua. Thời gian xử lý tính từ lúc duyệt (hoặc bắt đầu làm) đến lúc bàn giao.${elapsed}`
    + ` Khoảng hiển thị đi từ mốc 10% đến mốc 90% của các yêu cầu đó (nội suy), tức khoảng 80% yêu cầu tương tự; mốc giữa là ${ddmm(f.p50_date)}. Thống kê thuần trên dữ liệu thật, không dùng AI.`;
}

/**
 * "Dự báo xong" (RT-0518): the range in which about 80% of similar finished requests completed, next to the planned date,
 * a warning when it runs past the date told to the partner, and "Vì sao? / Sửa / Bỏ". Nothing at all when there is
 * no forecast (closed, delivered, too few similar requests) or the viewer hid it for this request.
 */
export function ForecastRow({ request, onEdit }: { request: RequestDetail; onEdit?: () => void }) {
  const me = useMe();
  const key = hiddenKey(me.user.email, request.id);
  const [hidden, setHidden] = useState(() => readHidden(key));
  const query = useQuery({
    queryKey: ['forecast', request.id, request.status, request.planned_date, request.updated_at],
    queryFn: () => api.forecast(request.id),
    enabled: !hidden,
    staleTime: 5 * 60_000,
  });
  const f = query.data?.forecast;
  if (hidden || !f) return null;
  const hide = () => {
    setHidden(true);
    try { window.localStorage.setItem(key, '1'); } catch { /* storage blocked: hidden until the page reloads */ }
  };
  const range = f.low_date === f.high_date ? ddmm(f.low_date) : `${ddmm(f.low_date)} – ${ddmm(f.high_date)}`;
  return (
    <div className="forecast stack-s" data-testid="forecast">
      <div className="spread"><span className="muted"><Bi k="fc.title" /></span><b className="num">{range}</b></div>
      <p className="hint">
        {f.sample_size === null ? <Bi k="fc.range" /> : <Bi k="fc.rangeN" vars={{ n: f.sample_size }} />}
      </p>
      {f.late && f.target_date && (
        <span className="pill warn" data-tip={f.late_reason}>
          <Bi k={f.target_kind === 'told' ? 'fc.lateTold' : 'fc.lateWanted'} vars={{ d: ddmm(f.target_date) }} />
        </span>
      )}
      <details className="forecast-why">
        <summary className="small"><Bi k="chip.why" /></summary>
        <p className="hint">{why(f)}</p>
        {f.late && <p className="hint">{f.late_reason}</p>}
      </details>
      <div className="row">
        {onEdit && <button type="button" className="btn sm" onClick={onEdit}><Bi k="fc.edit" /></button>}
        <button type="button" className="btn sm ghost" onClick={hide}><Bi k="fc.hide" /></button>
      </div>
    </div>
  );
}
