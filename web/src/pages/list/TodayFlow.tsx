import { useQuery } from '@tanstack/react-query';
import { api, type FlowReport } from '../../api';
import { duration } from '../metrics/format';
import { Bi } from '../../i18n/Bi';
import type { Key } from '../../i18n';

/** duration() rounds anything below a minute up to one; an empty week reads as zero here. */
const hoursText = (hours: number | null): string => (hours === 0 ? '0 giờ' : duration(hours));

/** Tiles shown, from the autonomy board's maths over the last 7 days (RT-0862). */
export function flowTiles(flow: FlowReport): { id: string; label: Key; value: string; hint: string }[] {
  const m = flow.metrics;
  const rate = m.rework.rate;
  return [
    {
      id: 'requester', label: 'flow.requester', value: hoursText(m.waiting.partner.hours + flow.needs_info_hours),
      hint: 'Giờ chờ đối tác/bên gửi trả lời, gồm thời gian "Cần bổ sung thông tin"',
    },
    { id: 'hub', label: 'flow.hub', value: hoursText(m.waiting.hub.hours), hint: 'Giờ chờ một yêu cầu khác của hub xây năng lực còn thiếu' },
    { id: 'owner', label: 'flow.owner', value: hoursText(m.waiting.owner.hours), hint: 'Giờ chờ chủ dự án quyết định' },
    {
      id: 'lead', label: 'flow.lead', value: hoursText(m.lead_time.p90_hours),
      hint: `90% yêu cầu hoàn tất trong khoảng này (${m.lead_time.n} yêu cầu)`,
    },
    {
      id: 'rework', label: 'flow.rework', value: rate === null ? '—' : `${Math.round(rate * 100)}%`,
      hint: `${m.rework.reopened}/${m.rework.closed} yêu cầu hoàn tất từng bị mở lại · AI gửi trả ${m.rework.sent_back}`,
    },
  ];
}

/** Compact flow tiles under the "Hôm nay" box: hours waiting by party, p90 lead time, sent-back rate (last 7 days). */
export function TodayFlow() {
  const query = useQuery({ queryKey: ['metrics', 'flow'], queryFn: api.flow, staleTime: 300_000 });
  if (query.isPending) return <p className="muted small today-flow-note" aria-busy="true"><Bi k="flow.loading" /></p>;
  if (query.error || !query.data) {
    return <p className="muted small today-flow-note"><Bi k="flow.failed" /> <button type="button" className="btn sm ghost" onClick={() => void query.refetch()}><Bi k="btn.retry" /></button></p>;
  }
  return (
    <div className="today-flow-wrap" data-testid="today-flow">
      <p id="today-flow-title" className="small muted today-flow-title"><Bi k="flow.title" /></p>
      <dl className="today-flow" aria-labelledby="today-flow-title">
        {flowTiles(query.data).map((tile) => (
          <div key={tile.id} className="today-tile" data-tip={tile.hint}>
            <dt className="small muted"><Bi k={tile.label} /></dt>
            <dd className="num">{tile.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
