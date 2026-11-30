import { useEffect, useState } from 'react';

/**
 * One-tap owner answer page (F3, RT-1537), opened from a decision push on the phone. No sign-in: the signed link in
 * the address is the authorisation, it answers one question once and expires (24 h by default). Options are large
 * buttons; a tap sends the answer and the AI continues on the request.
 */

interface AskView {
  request_id: number; code: string; ask_id: number; header: string; question: string;
  options: string[]; multi_select: boolean; expires_at: string;
}

type State =
  | { kind: 'loading' }
  | { kind: 'ask'; ask: AskView; sending: number | null; error: string }
  | { kind: 'done'; requestId: number; code: string; answer: string }
  | { kind: 'refused'; message: string };

const tokenOf = (path: string): string => decodeURIComponent(path.replace(/^\/a\//, '').split('/')[0] ?? '');

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', 'X-Request-Id': crypto.randomUUID() } });
  } catch {
    throw new Error('Không kết nối được máy chủ. Kiểm tra mạng rồi thử lại.');
  }
  const data = await response.json().catch(() => null) as (T & { message?: string }) | null;
  if (!response.ok) throw new Error(data?.message ?? `Lỗi máy chủ (${response.status}).`);
  if (data === null) throw new Error('Máy chủ trả lời không đọc được.');
  return data;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : 'Có lỗi không rõ. Mở yêu cầu trên web để trả lời.');

export function OwnerAnswer({ path = window.location.pathname }: { path?: string }) {
  const token = tokenOf(path);
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    let live = true;
    send<AskView>(`/a/${encodeURIComponent(token)}/ask`)
      .then((ask) => { if (live) setState({ kind: 'ask', ask, sending: null, error: '' }); })
      .catch((error: unknown) => { if (live) setState({ kind: 'refused', message: messageOf(error) }); });
    return () => { live = false; };
  }, [token]);

  const answer = async (ask: AskView, optionIndex: number) => {
    setState({ kind: 'ask', ask, sending: optionIndex, error: '' });
    try {
      const done = await send<{ request_id: number; code: string; answer: string }>(`/a/${encodeURIComponent(token)}`, {
        method: 'POST', body: JSON.stringify({ optionIndex }),
      });
      setState({ kind: 'done', requestId: done.request_id, code: done.code, answer: done.answer });
    } catch (error) {
      setState({ kind: 'ask', ask, sending: null, error: messageOf(error) });
    }
  };

  return (
    <main className="page owner-answer" style={{ maxWidth: 480, padding: 'var(--s5)', margin: '0 auto' }}>
      {state.kind === 'loading' && <p role="status">Đang mở câu hỏi…</p>}
      {state.kind === 'refused' && (
        <section className="card" role="alert">
          <div className="card-body stack">
            <h1 className="owner-answer-title">Không dùng được link này</h1>
            <p>{state.message}</p>
            <a className="btn block" href="/">Mở Request Tracking</a>
          </div>
        </section>
      )}
      {state.kind === 'done' && (
        <section className="card" role="status">
          <div className="card-body stack">
            <h1 className="owner-answer-title">Đã gửi câu trả lời</h1>
            <p>{state.code}: {state.answer}. AI làm tiếp theo lựa chọn này.</p>
            <a className="btn block" href={`/r/${state.requestId}`}>Xem yêu cầu</a>
          </div>
        </section>
      )}
      {state.kind === 'ask' && (
        <section className="card">
          <div className="card-head"><h2>{state.ask.code} · {state.ask.header || 'Cần quyết định'}</h2></div>
          <div className="card-body stack">
            <h1 className="owner-answer-title">{state.ask.question}</h1>
            <div className="stack" role="group" aria-label="Các phương án">
              {state.ask.options.map((label, index) => (
                <button
                  key={`${index}:${label}`}
                  type="button"
                  className={index === 0 ? 'btn primary block' : 'btn block'}
                  style={{ minHeight: 56, whiteSpace: 'normal', fontSize: '1.05rem' }}
                  disabled={state.sending !== null}
                  aria-busy={state.sending === index}
                  onClick={() => void answer(state.ask, index)}
                >
                  {state.sending === index ? 'Đang gửi…' : label}
                </button>
              ))}
            </div>
            {state.error && <p role="alert" className="hint">{state.error}</p>}
            <p className="hint">Link dùng một lần, hết hạn {new Date(state.ask.expires_at).toLocaleString('vi-VN')}.</p>
          </div>
        </section>
      )}
    </main>
  );
}
