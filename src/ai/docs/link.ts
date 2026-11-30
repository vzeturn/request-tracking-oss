import { htmlText } from './extract';

const MAX_LINK_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

/** Only public https pages: no credentials, no ports, no IP literals, no internal-looking names. */
export function checkLink(raw: string): URL {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error('Liên kết không hợp lệ.'); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:') throw new Error('Chỉ nhận liên kết https.');
  if (url.username || url.password || (url.port && url.port !== '443')) throw new Error('Liên kết có thông tin đăng nhập hoặc cổng lạ.');
  const internal = host === 'localhost' || !host.includes('.') || /^\d+(\.\d+){3}$/.test(host) || host.startsWith('[')
    || /\.(local|internal|lan|home|corp|localhost)$/.test(host);
  if (internal) throw new Error('Liên kết nội bộ không được phép.');
  return url;
}

export interface LinkContent { url: string; kind: 'text' | 'pdf'; text?: string; bytes?: Uint8Array }

async function readCapped(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_LINK_BYTES) { await reader.cancel(); break; }
    parts.push(value);
  }
  const out = new Uint8Array(Math.min(total, MAX_LINK_BYTES));
  let offset = 0;
  for (const part of parts) {
    const room = out.length - offset;
    if (room <= 0) break;
    out.set(part.subarray(0, room), offset);
    offset += Math.min(part.length, room);
  }
  return out;
}

/** Fetches a link as text (web page, plain text, JSON, CSV) or as a PDF; every redirect is checked again. */
export async function fetchLink(raw: string, fetcher: typeof fetch = fetch): Promise<LinkContent> {
  let url = checkLink(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetcher(url.toString(), {
      redirect: 'manual', signal: AbortSignal.timeout(10_000),
      headers: { 'User-Agent': 'RequestTracking-Reader/1.0', Accept: 'text/html,text/plain,application/json,application/pdf;q=0.9' },
    });
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get('Location');
      if (!next) throw new Error('Liên kết chuyển hướng không hợp lệ.');
      url = checkLink(new URL(next, url).toString());
      continue;
    }
    if (!response.ok) throw new Error(`Không mở được liên kết (mã ${response.status}). Trang có thể yêu cầu đăng nhập.`);
    const type = (response.headers.get('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase();
    const bytes = await readCapped(response);
    if (type === 'application/pdf') return { url: url.toString(), kind: 'pdf', bytes };
    if (type.startsWith('text/html') || type === 'application/xhtml+xml') return { url: url.toString(), kind: 'text', text: htmlText(new TextDecoder().decode(bytes)) };
    if (type.startsWith('text/') || type === 'application/json') return { url: url.toString(), kind: 'text', text: new TextDecoder().decode(bytes) };
    throw new Error('Liên kết này không phải trang văn bản hoặc PDF. Hãy tải tệp về rồi đính kèm.');
  }
  throw new Error('Liên kết chuyển hướng quá nhiều lần.');
}
