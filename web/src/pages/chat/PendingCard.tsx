import type { ChatPending } from '../../api';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

/**
 * A comment (with files for an attachment) on one of the person's own requests, sent only when they confirm. The files
 * are the ones already staged in the chat (paste, drop or the paperclip, RT-0472); the card only names them.
 */
export function PendingCard({ pending, busy, files, onConfirm, onCancel }: {
  pending: ChatPending; busy: boolean; files: File[]; onConfirm: () => void; onCancel: () => void;
}) {
  const attach = pending.action === 'attach_own_request';
  return (
    <section className="voice-confirm" aria-label={both('chat.confirmComment')}>
      <h3><Bi k={attach ? 'chat.attachTo' : 'chat.commentTo'} vars={{ code: pending.code }} /></h3>
      <p className="chat-quote">{pending.body}</p>
      {attach && (
        <p className="muted small">
          {files.length > 0
            ? <><Bi k="chat.sendFiles" vars={{ n: files.length }} /> {files.map((f) => f.name).join(', ')}.</>
            : <Bi k="chat.noFiles" />}
        </p>
      )}
      <div className="voice-actions">
        <button type="button" className="btn primary" disabled={busy || (attach && files.length === 0)} onClick={onConfirm}>
          <Bi k={busy ? 'btn.sending' : 'chat.confirmSend'} />
        </button>
        <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}><Bi k="cap.skip" /></button>
      </div>
    </section>
  );
}
