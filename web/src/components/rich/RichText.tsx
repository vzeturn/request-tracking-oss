import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import { useMemo } from 'react';
import type { ResolveImage } from './refs';
import './rich.css';

const marked = new Marked({ gfm: true, breaks: true, async: false });

const TAGS = ['p', 'br', 'strong', 'b', 'em', 'i', 's', 'del', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'a', 'img', 'hr',
  'table', 'thead', 'tbody', 'tr', 'th', 'td'];

/**
 * Markdown -> safe HTML: only formatting tags survive, links open in a new tab without access to this page, and a
 * picture shows only when it is one of the request's own attachments (no hot-linking outside images).
 */
export function renderMarkdown(markdown: string, resolve: ResolveImage): string {
  const html = marked.parse(markdown) as string;
  const fragment = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: TAGS, ALLOWED_ATTR: ['href', 'src', 'alt', 'title'],
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|att:)/i, RETURN_DOM_FRAGMENT: true,
  });
  for (const link of fragment.querySelectorAll('a')) {
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer nofollow');
  }
  for (const img of fragment.querySelectorAll('img')) {
    const url = resolve(img.getAttribute('src') ?? '');
    if (!url) {
      const gone = document.createElement('span');
      gone.className = 'rich-gone';
      gone.textContent = 'Ảnh đã bị gỡ';
      img.replaceWith(gone);
      continue;
    }
    img.setAttribute('src', url);
    img.setAttribute('loading', 'lazy');
    const wrap = document.createElement('a');
    wrap.href = url; wrap.target = '_blank'; wrap.rel = 'noopener noreferrer'; wrap.className = 'rich-img';
    img.replaceWith(wrap);
    wrap.append(img);
  }
  for (const table of fragment.querySelectorAll('table')) {
    // Wide tables (AI acceptance checklists) scroll on their own instead of widening the page.
    const wrap = document.createElement('div');
    wrap.className = 'rich-table';
    // A scrolling region must be reachable by keyboard (WCAG 2.1.1, axe scrollable-region-focusable).
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Bảng');
    table.replaceWith(wrap);
    wrap.append(table);
  }
  const box = document.createElement('div');
  box.append(fragment);
  return box.innerHTML;
}

/** Shows a description written in the editor; older plain-text descriptions read the same as before. */
export default function RichText({ markdown, resolve }: { markdown: string; resolve: ResolveImage }) {
  const html = useMemo(() => renderMarkdown(markdown, resolve), [markdown, resolve]);
  // Sanitised right above by renderMarkdown (DOMPurify allowlist + URL scheme allowlist).
  return <div className="rich-text" dangerouslySetInnerHTML={{ __html: html }} />;
}
