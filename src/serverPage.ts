/**
 * The few pages the Worker renders itself (sign-in refusals, device links, the console list), bilingual like the web
 * app (RT-0996): English on screen, Vietnamese in the same spot on hover, keyboard focus or a tap. Both texts share one
 * grid cell so nothing moves when the language flips, and both stay in the accessible name.
 */
export interface Bilingual { en: string; vi: string }

export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** One bilingual label. Both halves must already be HTML-safe (escape any value put into them). */
export const bi = ({ en, vi }: Bilingual): string =>
  en === vi ? en : `<span class="bi" tabindex="0"><span class="en" lang="en">${en}</span><span class="vi" lang="vi">${vi}</span></span>`;

const STYLE =
  '.bi{display:inline-grid;cursor:help}.bi>span{grid-area:1/1;transition:opacity .12s}.bi>.vi{opacity:0}' +
  '.bi>.en::after{content:" ";font-size:0}' +
  '.bi:is(:hover,:focus-visible,:active)>.vi,a:is(:hover,:focus-visible) .bi>.vi{opacity:1}' +
  '.bi:is(:hover,:focus-visible,:active)>.en,a:is(:hover,:focus-visible) .bi>.en{opacity:0}' +
  '.bi:focus-visible{outline:2px solid #FFC46B;outline-offset:2px;border-radius:4px}' +
  '@media (prefers-reduced-motion:reduce){.bi>span{transition:none}}';

export const OTHER_EMAIL: Bilingual = { en: 'Sign in with another e-mail', vi: 'Đăng nhập bằng e-mail khác' };

/** A small standalone page; `text` is trusted HTML built with bi() and escapeHtml(). */
export const serverPage = (title: Bilingual, text: string, status: number): Response => new Response(
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<title>${title.en}</title><style>${STYLE}</style><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0D0B1F;color:#F6F3FF;font:16px/1.6 system-ui,sans-serif">` +
  `<main style="max-width:440px;padding:24px;text-align:center"><h1 style="font-size:22px">${bi(title)}</h1><p style="color:#A9A2CC">${text}</p>` +
  `<p><a style="color:#FFC46B" href="/logout">${bi(OTHER_EMAIL)}</a></p></main></body></html>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
);
