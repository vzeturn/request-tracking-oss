// In-page probes of the demo crawler (RT-1407, ADR 0152). Each function runs inside the browser page (page.evaluate /
// addInitScript), so it is self-contained: no imports, no closures.

/** Before the page's scripts: LCP, CLS (largest session window), INP-like latency. Same rules as scripts/ui-check. */
export function vitalsProbe() {
  const v = { lcp: null, cls: 0, inp: null };
  window.__demoVitals = v;
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) v.lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
    let session = 0; let first = 0; let last = 0; let max = 0;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.hadRecentInput) continue;
        if (session > 0 && e.startTime - last < 1000 && e.startTime - first < 5000) session += e.value;
        else { session = e.value; first = e.startTime; }
        last = e.startTime;
        if (session > max) max = session;
        v.cls = max;
      }
    }).observe({ type: 'layout-shift', buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.interactionId) v.inp = Math.max(v.inp ?? 0, e.duration);
    }).observe({ type: 'event', durationThreshold: 16, buffered: true });
  } catch (error) {
    v.error = String(error);
  }
}

/**
 * Design-token and UX measurements of the visible page, plus UI labels for the industry checklist. strict (privacy
 * redact_text) reads labels from navigation, tabs, table headers and form labels only, where no record data lives.
 */
export function pageMetrics(strict) {
  const fonts = new Set(); const sizes = new Set(); const colors = new Set(); const bgs = new Set(); const radii = new Set(); const spacing = new Set();
  let spacingTotal = 0; let offGrid = 0; let tinyText = 0; let smallTargets = 0; let interactive = 0;
  const interactiveSel = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=checkbox],[role=menuitem]';
  const all = document.querySelectorAll('body *');
  for (let i = 0; i < all.length && i < 4000; i += 1) {
    const el = all[i];
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.bottom < 0 || r.top > innerHeight * 3) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
    let hasText = false;
    for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent.trim()) { hasText = true; break; }
    if (hasText) {
      fonts.add(cs.fontFamily.split(',')[0].trim().replace(/["']/g, '').toLowerCase());
      sizes.add(cs.fontSize); colors.add(cs.color);
      if (parseFloat(cs.fontSize) < 12) tinyText += 1;
    }
    if (cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent') bgs.add(cs.backgroundColor);
    if (cs.borderTopLeftRadius && cs.borderTopLeftRadius !== '0px') radii.add(cs.borderTopLeftRadius);
    for (const p of [cs.paddingTop, cs.paddingLeft, cs.marginTop, cs.marginBottom, cs.rowGap, cs.columnGap]) {
      const value = Math.round(parseFloat(p));
      if (!(value > 0)) continue;
      spacing.add(value); spacingTotal += 1;
      if (value % 4 !== 0) offGrid += 1;
    }
    if (el.matches(interactiveSel)) {
      interactive += 1;
      if (r.width < 24 || r.height < 24) smallTargets += 1;
    }
  }
  let cssVars = 0;
  const root = getComputedStyle(document.documentElement);
  for (let i = 0; i < root.length; i += 1) if (root[i].startsWith('--')) cssVars += 1;
  let dark = /dark/.test(root.colorScheme || '') || !!document.querySelector('meta[name="color-scheme"][content*="dark"]');
  if (!dark) {
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      for (const rule of rules) {
        const text = rule.conditionText || rule.selectorText || '';
        if (/prefers-color-scheme:\s*dark|\.dark\b|data-theme=["']?dark|data-mode=["']?dark/.test(text)) { dark = true; break; }
      }
      if (dark) break;
    }
  }
  const pick = strict
    ? 'nav a, [role=navigation] a, [role=tab], [role=menuitem], th, [role=columnheader], label'
    : 'nav a, [role=navigation] a, [role=tab], [role=menuitem], th, [role=columnheader], label, h1, h2, h3, button, legend';
  const labels = [];
  for (const el of document.querySelectorAll(pick)) {
    const text = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    if (text.length >= 2 && text.length <= 40 && !/[0-9@]/.test(text) && !labels.includes(text)) labels.push(text);
    if (labels.length >= 80) break;
  }
  return {
    tokens: {
      css_vars: cssVars, font_families: fonts.size, font_sizes: sizes.size, text_colors: colors.size, bg_colors: bgs.size, radii: radii.size,
      spacing_values: spacing.size, off_grid_ratio: spacingTotal ? offGrid / spacingTotal : 0, dark_mode: dark,
    },
    ux: {
      small_targets: smallTargets, tiny_text: tinyText, overflow_x: document.documentElement.scrollWidth > innerWidth + 1,
      h1: document.querySelectorAll('h1').length, has_main: !!document.querySelector('main,[role=main]'),
      has_nav: !!document.querySelector('nav,[role=navigation]'), interactive,
    },
    labels,
  };
}

/**
 * privacy redact_text: every letter and digit of text outside the UI chrome (navigation, tabs, menus, table and column
 * headers, form labels, page titles) becomes a block, so the picture keeps the layout but no record data.
 */
export function redactText() {
  const keep = 'nav, [role=navigation], [role=tablist], [role=menu], [role=menubar], th, [role=columnheader], label, h1, legend, title, style, script, noscript';
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let redacted = 0;
  for (const node of nodes) {
    const parent = node.parentElement;
    if (!parent || parent.closest(keep) || !node.textContent.trim()) continue;
    node.textContent = node.textContent.replace(/[\p{L}\p{N}]/gu, '\u2588');
    redacted += 1;
  }
  for (const el of document.querySelectorAll('input, textarea')) {
    if (el.type === 'hidden') continue;
    el.setAttribute('value', ''); el.value = ''; el.setAttribute('placeholder', '\u2588\u2588\u2588');
  }
  return redacted;
}
