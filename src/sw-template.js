// Service worker: makes the app itself work offline and serves map tiles
// from the device. The precache list and version are filled in at build time.
const VERSION = '__VERSION__';
const PRECACHE = __PRECACHE__;
const SHELL = 'shell-' + VERSION;
const OFFLINE = 'tiles-offline'; // user-downloaded areas: never trimmed
const BROWSE = 'tiles-browse'; // tiles seen while browsing: trimmed to a cap
const BROWSE_MAX = 6000;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  // Keep the previous version too: a page that is still open on it can keep
  // loading its lazy chunks (e.g. the FIT decoder) after the update.
  e.waitUntil(
    caches.keys()
      .then((keys) => {
        const shells = keys.filter((k) => k.startsWith('shell-') && k !== SHELL).sort().reverse();
        return Promise.all(shells.slice(1).map((k) => caches.delete(k)));
      })
      .then(() => self.clients.claim()),
  );
});

const TILE_RE = /\/\d+\/\d+\/\d+(@2x)?(\.(png|jpe?g|webp|pbf|mvt))?(\?.*)?$/i;

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    if (url.pathname.endsWith('.pmtiles')) return;
    e.respondWith(shell(req));
  } else if (TILE_RE.test(url.pathname + url.search)) {
    e.respondWith(tile(req));
  }
});

async function shell(req) {
  const cache = await caches.open(SHELL);
  if (req.mode === 'navigate') {
    // Always open the current version's page.
    const index = (await cache.match('./index.html', { ignoreVary: true })) || (await cache.match('./', { ignoreVary: true }));
    if (index) return index;
  }
  // ignoreVary: the server may send "Vary: Origin" and module scripts are
  // requested with an Origin header, which would otherwise never match.
  const hit = (await cache.match(req, { ignoreSearch: true, ignoreVary: true })) ||
    (await caches.match(req, { ignoreSearch: true, ignoreVary: true }));
  if (hit) return hit;
  return fetch(req);
}

let puts = 0;
async function tile(req) {
  const hit = await caches.match(req.url, { ignoreVary: true });
  if (hit) return hit;
  try {
    const res = await fetch(req);
    // cache:'no-store' = the downloader, which stores tiles itself
    if (res.ok && req.cache !== 'no-store') {
      const copy = res.clone();
      caches.open(BROWSE).then((c) => c.put(req.url, copy)).then(() => {
        if (++puts % 200 === 0) trim();
      });
    }
    return res;
  } catch (err) {
    // No signal and not downloaded. 504 (not 404) so the downloader can tell
    // "couldn't reach the server" from "this tile doesn't exist".
    return new Response(null, { status: 504, statusText: 'offline' });
  }
}

async function trim() {
  const c = await caches.open(BROWSE);
  const keys = await c.keys();
  const extra = keys.length - BROWSE_MAX;
  for (let i = 0; i < extra; i++) await c.delete(keys[i]);
}
