import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { STATUSES, type Status } from '@shared';
import { api, type ChatRequestRef } from '../../api';
import { StatusPill, errorText } from '../../components/ui';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

/** The status pill of a request the chat lists; a status this build does not know is shown as plain text. */
export function RefStatus({ status }: { status: string }) {
  if (!status) return null;
  return (STATUSES as readonly string[]).includes(status) ? <StatusPill status={status as Status} /> : <span className="muted small">{status}</span>;
}

/** A request created from the conversation (RT-1690): what was filed, read from the request itself, and the way to it. */
export function RequestReview({ request, project }: { request: ChatRequestRef; project: string | undefined }) {
  const detail = useQuery({ queryKey: ['request', request.id], queryFn: () => api.request(request.id) });
  const title = detail.data?.title ?? request.title;
  return (
    <section className="voice-confirm chat-made" aria-label={both('chat.madeRegion', { code: request.code })}>
      <h3><span className="chat-code">{request.code}</span> {title}</h3>
      <div className="chat-made-meta">
        <RefStatus status={detail.data?.status ?? request.status} />
        {(detail.data?.project_name ?? project) && <span className="muted small">{detail.data?.project_name ?? project}</span>}
      </div>
      {detail.isPending && <p className="muted small" role="status"><Bi k="ui.loading" />…</p>}
      {detail.isError && <p className="err small" role="alert">{errorText(detail.error)}</p>}
      {detail.data?.description && <p className="chat-made-desc">{detail.data.description}</p>}
      <div className="voice-actions">
        <Link className="btn" to={`/r/${request.id}`}><Bi k="chat.openRequest" /></Link>
      </div>
    </section>
  );
}
