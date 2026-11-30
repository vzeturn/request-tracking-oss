import { useState } from 'react';
import type { RequestDetail } from '@shared';
import { api } from '../../../api';
import { useMe } from '../../../App';
import { FilePicker } from '../../../components/Files';
import { errorText, useToast } from '../../../components/ui';
import { withPendingComment } from '../../../undo';
import { useUndo } from '../../../useUndo';
import { Bi } from '../../../i18n/Bi';
import { both, t } from '../../../i18n';

/** Writing to the timeline: a reply to "Yêu cầu bổ sung" or a plain comment, with files. */
export function Composer({ request, onChange }: { request: RequestDetail; onChange: (next: RequestDetail) => void }) {
  const me = useMe();
  const toast = useToast();
  const undoable = useUndo();
  const canReply = request.actions.includes('resubmit');
  const [mode, setMode] = useState<'reply' | 'comment'>('reply');
  const replying = canReply && mode === 'reply';
  const [body, setBody] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [internal, setInternal] = useState(false);
  const [busy, setBusy] = useState(false);
  const canWrite = me.user.role !== 'viewer';
  const min = replying ? 5 : 1;

  /** A plain comment shows in the timeline at once ("đang gửi"); the server hears of it after 5 seconds unless undone. */
  const sendComment = () => {
    const sent = { body, internal, files };
    // Fixed once: the view is rebuilt on every refresh, and the row must keep its identity.
    const tempId = -Date.now();
    const at = new Date().toISOString();
    const giveBack = () => { setBody(sent.body); setFiles(sent.files); setInternal(sent.internal); };
    setBody(''); setFiles([]); setInternal(false);
    void undoable({
      requestId: request.id, text: 'Đã gửi bình luận',
      optimistic: (current) => withPendingComment(current, { author: me.user.name, author_kind: me.user.role, body: sent.body, internal: sent.internal }, tempId, at),
      warnOnLeave: sent.files.length > 0,
      commit: async (keepalive) => {
        const ids: string[] = [];
        for (const file of sent.files) ids.push((await api.upload(request.id, file, true)).id);
        return api.comment(request.id, { body: sent.body, internal: sent.internal, attachment_ids: ids }, keepalive);
      },
      onUndo: giveBack,
      onFailure: giveBack,
    });
  };

  const send = async () => {
    if (!replying) { sendComment(); return; }
    setBusy(true);
    try {
      // Files go up first as drafts; they become part of the message only when it is saved.
      const ids: string[] = [];
      for (const file of files) ids.push((await api.upload(request.id, file, true)).id);
      onChange(await api.act(request.id, { action: 'resubmit', note: body, attachment_ids: ids }));
      setBody(''); setFiles([]); setInternal(false);
      toast('Đã gửi trả lời. Yêu cầu tiếp tục được xử lý.');
    } catch (error) {
      toast(errorText(error), true);
    } finally {
      setBusy(false);
    }
  };

  if (!canWrite) return null;
  return (
    <form className={`composer${replying ? ' reply' : ''}`} onSubmit={(e) => { e.preventDefault(); void send(); }}>
      {canReply && (
        <div className="spread">
          <b><Bi k={replying ? 'cm.replyTitle' : 'cm.commentTitle'} /></b>
          <button type="button" className="btn ghost sm" onClick={() => setMode(replying ? 'comment' : 'reply')}><Bi k={replying ? 'cm.onlyComment' : 'cm.replyTitle'} /></button>
        </div>
      )}
      <textarea
        className="textarea" rows={replying ? 4 : 3} value={body} maxLength={5000} onChange={(e) => setBody(e.target.value)}
        placeholder={t(replying ? 'cm.replyPh' : 'cm.commentPh')} aria-label={both(replying ? 'cm.replyBody' : 'cm.commentBody')}
      />
      <FilePicker files={files} onChange={setFiles} maxBytes={me.upload.max_bytes} extensions={me.upload.extensions} compact={!replying} />
      <div className="spread">
        {me.user.role === 'owner' && !replying
          ? <label className="row small"><input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} /> <Bi k="cm.internal" /></label>
          : <span className="hint">{replying && <Bi k="cm.afterReply" />}</span>}
        <button className={`btn ${replying ? 'primary' : ''}`} disabled={busy || body.trim().length < min}>
          <Bi k={busy ? 'btn.sending' : replying ? 'cm.sendReply' : 'cm.sendComment'} />
        </button>
      </div>
    </form>
  );
}
