/* Service worker of Request Tracking (RT-0366 L4): installable app, offline app shell, device notifications.
   Never caches /api or any other door the Worker answers itself: data always comes fresh from the server. */
const SHELL = 'rt-shell-v1';
const ASSETS = 'rt-assets-v1';
const WORKER_PATHS = /^\/(api|mcp|discord|f|login|logout|device|sync|hooks|oidc|\.well-known|consoles|healthz)(\/|$)/;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL)
      .then((cache) => cache.add(new Request('/', { credentials: 'include' })))
      // Offline fallback is a nicety: an install must not fail because the shell could not be fetched (e.g. Access bounce).
      .catch((error) => console.warn('rt-sw: shell not cached', error))
      .then(() => self.skipWaiting()),
  );
});

const entryChunks = (html) => new Set(html.match(/\/assets\/[^"'\s)]+/g) ?? []);

/**
 * Stores a fresh shell. When it names other entry bundles than the cached one (a new build was deployed; sw.js itself
 * does not change per build), cached hashed bundles the new shell does not reference are dropped. Lazily loaded
 * chunks of the new build are cached again on first use.
 */
async function storeShell(response) {
  const html = await response.clone().text();
  const shells = await caches.open(SHELL);
  const previous = await shells.match('/');
  const before = previous ? entryChunks(await previous.text()) : new Set();
  await shells.put('/', response);
  const live = entryChunks(html);
  if (before.size === live.size && [...live].every((path) => before.has(path))) return;
  const cache = await caches.open(ASSETS);
  const entries = await cache.keys();
  await Promise.all(entries.filter((entry) => !live.has(new URL(entry.url).pathname)).map((entry) => cache.delete(entry)));
}

const freshShell = (response) => response.ok && response.type === 'basic' && !response.redirected;

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== SHELL && key !== ASSETS).map((key) => caches.delete(key))))
      .then(() => fetch(new Request('/', { credentials: 'include', cache: 'no-store' })))
      .then((response) => (freshShell(response) ? storeShell(response) : undefined))
      .catch((error) => console.warn('rt-sw: shell not refreshed', error))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || WORKER_PATHS.test(url.pathname)) return;

  if (request.mode === 'navigate') {
    // Network first; the cached shell only when the network is gone. A fresh shell replaces the cached one.
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (freshShell(response)) {
            event.waitUntil(storeShell(response.clone()).catch((error) => console.warn('rt-sw: shell not stored', error)));
          }
          return response;
        })
        .catch(async (error) => {
          const shell = await caches.match('/', { cacheName: SHELL });
          if (shell) return shell;
          throw error;
        }),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    // Vite's hashed bundles never change under one name: cache first.
    event.respondWith(
      caches.match(request, { cacheName: ASSETS }).then((hit) => hit ?? fetch(request).then((response) => {
        if (response.ok && response.type === 'basic') {
          const copy = response.clone();
          event.waitUntil(caches.open(ASSETS).then((cache) => cache.put(request, copy)));
        }
        return response;
      })),
    );
  }
});

self.addEventListener('push', (event) => {
  let message = { title: 'Request Tracking', body: '', url: '/' };
  if (event.data) {
    try {
      message = { ...message, ...event.data.json() };
    } catch (error) {
      // A plain-text payload is shown as the body rather than dropped.
      console.warn('rt-sw: push payload is not JSON', error);
      message.body = event.data.text();
    }
  }
  event.waitUntil(self.registration.showNotification(String(message.title), {
    body: String(message.body ?? ''),
    icon: '/icons/icon-192.png',
    badge: '/icons/maskable-192.png',
    tag: message.tag ? String(message.tag) : undefined,
    lang: 'vi',
    data: { url: String(message.url ?? '/') },
    // A high-risk owner alert (RT-0866) stays on screen until handled, rings even if a same-tag one is shown, and vibrates.
    ...(message.high ? { requireInteraction: true, silent: false, vibrate: [200, 100, 200, 100, 400], renotify: Boolean(message.tag) } : {}),
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  let target = new URL('/', self.location.origin);
  try {
    const wanted = new URL(event.notification.data?.url ?? '/', self.location.origin);
    // Only pages of this app are opened from a notification.
    if (wanted.origin === self.location.origin) target = wanted;
  } catch (error) {
    console.warn('rt-sw: bad notification url', error);
  }
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const same = windows.find((client) => client.url === target.href);
    if (same) return same.focus();
    const any = windows.find((client) => new URL(client.url).origin === target.origin && 'navigate' in client);
    if (any) {
      try {
        const moved = await any.navigate(target.href);
        if (moved) return moved.focus();
      } catch (error) {
        console.warn('rt-sw: could not reuse the open window', error);
      }
    }
    return self.clients.openWindow(target.href);
  })());
});
