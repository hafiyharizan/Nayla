/* Offline support: cache the shell, but always prefer a fresh copy over the
 * cached one when the network is available.
 *
 * This used to be cache-first-with-background-refresh: fast, but it means an
 * existing visitor keeps seeing whatever was cached on their FIRST visit,
 * with each visit only quietly updating the cache for "next time" — which
 * for a one-off feature like the install prompt below never actually
 * arrives, because nothing tells them to reload twice. Network-first fixes
 * that outright: online, you always get what's actually deployed; offline,
 * you fall back to the last good copy, so nothing is lost.
 *
 * "Fresh" has to mean fresh from the server, not from the browser's HTTP
 * cache: GitHub Pages lets files be cached for ten minutes, and a plain
 * fetch() takes that copy. After a deploy that mixed versions — a new
 * index.html with an old home.js — and Home stopped drawing after the
 * photo. Every request here therefore revalidates (cache: 'no-cache'): the
 * server answers 304 Not Modified when nothing changed, so it stays cheap.
 *
 * CACHE is bumped whenever the shell's file list changes, so activate()
 * actually has something to clean up — the version number itself does no
 * work beyond giving that comparison something to look at.
 */
const CACHE = 'nayla-v18';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './js/theme.js',
  './js/config.js',
  './js/format.js',
  './js/who.js',
  './js/features.js',
  './js/store.js',
  './js/day.js',
  './js/sync.js',
  './js/guest.js',
  './js/photos.js',
  './js/wake.js',
  './js/sheet.js',
  './js/voice.js',
  './js/qr.js',
  './js/pair.js',
  './js/install.js',
  './js/growing.js',
  './js/next.js',
  './js/alerts.js',
  './js/carousel.js',
  './js/since.js',
  './js/home.js',
  './js/app.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE)
    .then(c => c.addAll(SHELL.map(url => new Request(url, { cache: 'no-cache' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  // Only the app's own files; anything else goes straight to the network.
  if (new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request, { cache: 'no-cache' })
      .then(res => {
        // Clone now, before the page starts reading the body: cloned later,
        // once the cache had opened, it failed silently and the offline copy
        // stayed whatever was there at install.
        if (res.ok) {
          const copy = res.clone();
          event.waitUntil(caches.open(CACHE).then(c => c.put(event.request, copy)));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
