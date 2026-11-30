/*
 * RT element picker (Orca F2, RT-1536). Off unless the hub setting orca_f2_enabled is on.
 *
 * On a page of the project's running product (a host in the project's ui_hosts setting), load it with a bookmarklet:
 *   javascript:(()=>{const s=document.createElement('script');s.src='https://<rt host>/pick-element.js?request=<id>';document.body.appendChild(s)})()
 * Hover highlights an element, a click picks it, Esc cancels. The capture (CSS selector, outerHTML, a computed-style
 * subset, its box and a cropped PNG) is built from a redacted copy: typed values, contact details, names and anything
 * inside an element marked as personal data are masked before the copy is serialised or drawn. The page cannot send it
 * to RT with the viewer's RT session itself (the session cookie is SameSite=Lax), so the click opens a small RT window
 * (pick-element.html, this same script in receiver mode), which checks the page's origin against ui_hosts, posts the
 * capture with the viewer's session and reports back. The server redacts every field again before it stores anything.
 */
(function () {
  'use strict';
  var script = document.currentScript;
  var src = new URL(script && script.src ? script.src : location.href);
  var RT = src.origin;
  var MASK = '[redacted]';
  var HTML_MAX = 48 * 1024;
  var PNG_MAX = 300 * 1024;
  var EMAIL = /[\w.%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
  var PHONE = /\+?\d[\d\s().-]{7,18}\d/g;
  var TOKEN = /\b(?:Bearer\s+\S+|eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*|(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{24,})/g;
  var NAME = /\p{Lu}[\p{Ll}\p{M}]+(?:[ \u00a0]+\p{Lu}[\p{Ll}\p{M}]+){1,4}/gu;
  var CAPS_NAME = /\p{Lu}[\p{Lu}\p{M}]+(?:[ \u00a0]+\p{Lu}[\p{Lu}\p{M}]+){1,4}/gu;
  var PII_MARK = /name|e-?mail|phone|\btel\b|mobile|guest|passport|address|birth|\bdob\b|cccd|cmnd|identity|national-?id|customer|khach/i;
  var STYLE_KEYS = ['display', 'position', 'box-sizing', 'width', 'height', 'margin', 'padding', 'border', 'border-radius',
    'color', 'background-color', 'background-image', 'opacity', 'font-family', 'font-size', 'font-weight', 'line-height',
    'letter-spacing', 'text-align', 'text-transform', 'white-space', 'overflow', 'z-index', 'flex-direction', 'justify-content',
    'align-items', 'gap', 'grid-template-columns', 'box-shadow', 'transform', 'visibility', 'cursor'];
  var TEXT_ATTRS = ['title', 'alt', 'aria-label', 'aria-description', 'aria-valuetext', 'placeholder', 'label', 'data-tooltip', 'data-title'];

  function redactText(text) {
    var digits = function (m) { var n = m.replace(/\D/g, '').length; return n >= 9 && n <= 15 ? '[phone]' : m; };
    return text.replace(EMAIL, '[email]').replace(TOKEN, '[token]').replace(PHONE, digits).replace(NAME, '[name]').replace(CAPS_NAME, '[name]');
  }

  function marked(el) {
    if (el.hasAttribute('data-pii') || el.hasAttribute('data-private') || el.hasAttribute('data-sensitive')) return true;
    return ['class', 'id', 'name', 'autocomplete', 'itemprop', 'data-field', 'data-testid', 'aria-label'].some(function (a) {
      var v = el.getAttribute(a);
      return v !== null && PII_MARK.test(v);
    });
  }

  /** Masks the copy in place: typed values, scripts, comments, marked elements, then every text and human attribute. */
  function redactCopy(root) {
    var drop = root.querySelectorAll('script, noscript, template, iframe, object, embed');
    for (var i = 0; i < drop.length; i++) drop[i].remove();
    var all = [root].concat(Array.prototype.slice.call(root.querySelectorAll('*')));
    all.forEach(function (el) {
      ['value', 'data-value', 'srcdoc'].forEach(function (a) { el.removeAttribute(a); });
      var tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') { el.removeAttribute('value'); if (tag === 'TEXTAREA') el.textContent = ''; }
      if (tag === 'OPTION') el.textContent = '';
      var pii = marked(el) || (el.parentElement && el.parentElement.closest('[data-rt-pii]'));
      if (pii) el.setAttribute('data-rt-pii', '');
      for (var j = 0; j < el.attributes.length; j++) {
        var attr = el.attributes[j];
        var name = attr.name.toLowerCase();
        if (TEXT_ATTRS.indexOf(name) !== -1 || name.indexOf('data-') === 0 && name !== 'data-rt-pii') {
          attr.value = pii || PII_MARK.test(name) ? MASK : redactText(attr.value);
        } else if (name === 'href' || name === 'src') {
          attr.value = attr.value.split(/[?#]/)[0];
        }
      }
    });
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_COMMENT);
    var nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(function (node) {
      if (node.nodeType === Node.COMMENT_NODE) { node.remove(); return; }
      var owner = node.parentElement;
      node.nodeValue = owner && owner.closest('[data-rt-pii]') && node.nodeValue.trim() ? MASK : redactText(node.nodeValue);
    });
    all.forEach(function (el) { el.removeAttribute('data-rt-pii'); });
    return root;
  }

  function selectorOf(el) {
    var parts = [];
    for (var node = el; node && node.nodeType === 1 && parts.length < 6; node = node.parentElement) {
      if (node.id && document.querySelectorAll('#' + CSS.escape(node.id)).length === 1) { parts.unshift('#' + CSS.escape(node.id)); break; }
      var part = node.tagName.toLowerCase();
      var parent = node.parentElement;
      if (parent) {
        var same = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === node.tagName; });
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
    }
    return parts.join(' > ');
  }

  function styleOf(el) {
    var computed = getComputedStyle(el);
    var out = {};
    STYLE_KEYS.forEach(function (k) { var v = computed.getPropertyValue(k); if (v) out[k] = v.slice(0, 300); });
    return out;
  }

  /** A copy of the element with each node's computed style inlined, for drawing; null when it is too large to draw. */
  function styledCopy(el) {
    var source = [el].concat(Array.prototype.slice.call(el.querySelectorAll('*')));
    if (source.length > 1500) return null;
    var copy = el.cloneNode(true);
    var target = [copy].concat(Array.prototype.slice.call(copy.querySelectorAll('*')));
    source.forEach(function (node, i) {
      var computed = getComputedStyle(node);
      var css = '';
      for (var j = 0; j < computed.length; j++) css += computed[j] + ':' + computed.getPropertyValue(computed[j]) + ';';
      if (target[i]) target[i].setAttribute('style', css);
    });
    return redactCopy(copy);
  }

  /** The element drawn from its redacted copy as a PNG (base64), at most 300 KB; '' with a reason when it cannot be. */
  function drawPng(el, box) {
    return new Promise(function (resolve) {
      var copy = styledCopy(el);
      if (!copy || box.w < 1 || box.h < 1) { resolve({ png: '', note: 'too large or empty to draw' }); return; }
      var w = Math.min(Math.ceil(box.w), 2000);
      var h = Math.min(Math.ceil(box.h), 2000);
      var xhtml = new XMLSerializer().serializeToString(copy);
      var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '"><foreignObject width="100%" height="100%">' +
        '<div xmlns="http://www.w3.org/1999/xhtml">' + xhtml + '</div></foreignObject></svg>';
      var img = new Image();
      img.onload = function () {
        var scales = [1, 0.6, 0.35];
        for (var i = 0; i < scales.length; i++) {
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(w * scales[i]));
          canvas.height = Math.max(1, Math.round(h * scales[i]));
          var g = canvas.getContext('2d');
          g.drawImage(img, 0, 0, canvas.width, canvas.height);
          var data;
          try {
            data = canvas.toDataURL('image/png').split(',')[1] || '';
          } catch (error) {
            // A tainted canvas (some browsers taint any foreignObject drawing): send the capture without a picture.
            console.warn('RT pick: picture not drawn', error);
            resolve({ png: '', note: 'the browser refused to draw it (' + error.name + ')' });
            return;
          }
          if (data.length * 0.75 <= PNG_MAX) { resolve({ png: data, note: '' }); return; }
        }
        resolve({ png: '', note: 'picture over 300 KB' });
      };
      img.onerror = function () { resolve({ png: '', note: 'the browser could not render the copy' }); };
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
  }

  function build(el) {
    var rect = el.getBoundingClientRect();
    var box = { x: rect.left + scrollX, y: rect.top + scrollY, w: rect.width, h: rect.height };
    var html = redactCopy(el.cloneNode(true)).outerHTML;
    if (html.length > HTML_MAX) html = html.slice(0, HTML_MAX);
    var style = styleOf(el);
    Object.keys(style).forEach(function (k) { style[k] = redactText(style[k]); });
    return drawPng(el, box).then(function (shot) {
      return { capture: { selector: redactText(selectorOf(el)), html: html, style: style, box: box, pngBase64: shot.png }, note: shot.note };
    });
  }

  function picker() {
    if (window.__rtPick) return;
    var requestId = src.searchParams.get('request') || '';
    if (!/^\d+$/.test(requestId)) { alert('RT pick: the script needs ?request=<id>.'); return; }
    window.__rtPick = true;
    var frame = document.createElement('div');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #2563eb;background:rgba(37,99,235,.12);border-radius:2px;display:none';
    var bar = document.createElement('div');
    bar.setAttribute('role', 'status');
    bar.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;padding:8px 14px;border-radius:8px;' +
      'background:#111827;color:#fff;font:14px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.3)';
    bar.textContent = 'RT-' + requestId + ': click an element to attach it as evidence. Esc cancels.';
    document.body.appendChild(frame);
    document.body.appendChild(bar);
    var current = null;
    var popup = null;
    var pending = null;

    function stop() {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      frame.remove();
      setTimeout(function () { bar.remove(); window.__rtPick = false; }, 6000);
    }
    function onMove(e) {
      var el = e.target;
      if (!(el instanceof Element) || el === frame || el === bar) return;
      current = el;
      var r = el.getBoundingClientRect();
      frame.style.display = 'block';
      frame.style.left = r.left + 'px'; frame.style.top = r.top + 'px';
      frame.style.width = r.width + 'px'; frame.style.height = r.height + 'px';
    }
    function onKey(e) { if (e.key === 'Escape') { bar.textContent = 'RT pick cancelled.'; stop(); } }
    function onClick(e) {
      if (!current) return;
      e.preventDefault();
      e.stopPropagation();
      var el = current;
      // Opened inside the click, so the browser lets the window through.
      popup = window.open(RT + '/pick-element.html#request=' + requestId, 'rt-pick-element', 'width=440,height=360');
      if (!popup) { bar.textContent = 'RT pick: allow pop-ups for this page, then click again.'; return; }
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      frame.style.display = 'none';
      bar.textContent = 'Preparing the capture...';
      pending = build(el).then(function (built) {
        bar.textContent = built.note ? 'Sending without a picture: ' + built.note + '.' : 'Sending to RT...';
        return built.capture;
      });
    }
    window.addEventListener('message', function (e) {
      if (e.origin !== RT || !popup || e.source !== popup || !e.data) return;
      if (e.data.type === 'rt-pick-ready' && pending) {
        pending.then(function (capture) { popup.postMessage({ type: 'rt-pick-capture', capture: capture }, RT); });
      } else if (e.data.type === 'rt-pick-done') {
        bar.textContent = e.data.ok ? 'Attached to RT-' + requestId + '.' : 'RT refused it: ' + String(e.data.error || 'unknown error');
        stop();
      }
    });
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
  }

  function receiver() {
    var status = document.getElementById('status');
    var say = function (text) { if (status) status.textContent = text; };
    var requestId = (/request=(\d+)/.exec(location.hash) || [])[1];
    var opener = window.opener;
    if (!requestId || !opener) { say('Open this window from the RT element picker on the product page.'); return; }
    fetch('/api/requests/' + requestId + '/element-hosts', { credentials: 'same-origin' })
      .then(function (r) { return r.json().then(function (body) { if (!r.ok) throw new Error(body.message || body.error || ('HTTP ' + r.status)); return body; }); })
      .then(function (body) {
        var hosts = Array.isArray(body.hosts) ? body.hosts : [];
        if (!hosts.length) { say('The project has no ui_hosts registered for element picking.'); return; }
        window.addEventListener('message', function (e) {
          if (e.source !== opener || hosts.indexOf(e.origin) === -1 || !e.data || e.data.type !== 'rt-pick-capture') return;
          say('Sending...');
          var body = Object.assign({}, e.data.capture, { origin: e.origin });
          fetch('/api/requests/' + requestId + '/element-evidence', {
            method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
          }).then(function (r) {
            return r.json().then(function (out) {
              if (!r.ok) throw new Error(out.message || out.error || ('HTTP ' + r.status));
              say('Attached to RT-' + requestId + '. You can close this window.');
              opener.postMessage({ type: 'rt-pick-done', ok: true }, e.origin);
              setTimeout(function () { window.close(); }, 1500);
            });
          }).catch(function (error) {
            say('Not attached: ' + error.message);
            opener.postMessage({ type: 'rt-pick-done', ok: false, error: error.message }, e.origin);
          });
        });
        // A message to an origin the opener is not on is dropped by the browser: only a registered host hears this.
        hosts.forEach(function (host) { opener.postMessage({ type: 'rt-pick-ready' }, host); });
        say('Waiting for the capture from the product page...');
      })
      .catch(function (error) { say('Cannot pick for RT-' + requestId + ': ' + error.message + ' (sign in to RT in this window, then click again).'); });
  }

  if (location.origin === RT && document.documentElement.hasAttribute('data-rt-pick')) receiver();
  else picker();
})();
