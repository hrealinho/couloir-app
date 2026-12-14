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
    // No signal and not downloaded. Terrain can be rebuilt from a coarser
    // stored tile (offline areas save terrain at the source data's own
    // resolution); anything else gets a 504 (not 404) so the downloader can
    // tell "couldn't reach the server" from "this tile doesn't exist".
    if (req.cache !== 'no-store') {
      const up = await demFromParent(req.url).catch(() => null);
      if (up) return up;
    }
    return new Response(null, { status: 504, statusText: 'offline' });
  }
}

// ---------- terrain: build a missing high-zoom tile from a stored parent ----------
// Elevations are decoded and bilinearly interpolated (then re-encoded), not
// scaled as an image: scaling the colour channels would make stair-steps.
const DEM_RE = /\/terrarium\/(\d+)\/(\d+)\/(\d+)\.png$/;
const decoded = new Map(); // url -> Promise<Float32Array|null>
function decodeDem(url) {
  let p = decoded.get(url);
  if (!p) {
    p = (async () => {
      const hit = await caches.match(url, { ignoreVary: true });
      if (!hit) return null;
      const bmp = await createImageBitmap(await hit.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      const c = new OffscreenCanvas(256, 256);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0, 256, 256);
      const px = ctx.getImageData(0, 0, 256, 256).data;
      const out = new Float32Array(65536);
      for (let i = 0; i < 65536; i++) out[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
      return out;
    })();
    decoded.set(url, p);
    p.then((v) => { if (!v && decoded.get(url) === p) decoded.delete(url); }); // remember hits only
    if (decoded.size > 48) decoded.delete(decoded.keys().next().value);
  } else {
    decoded.delete(url);
    decoded.set(url, p);
  }
  return p;
}

async function demFromParent(url) {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const m = DEM_RE.exec(url);
  if (!m) return null;
  const z = +m[1], x = +m[2], y = +m[3];
  const at = (zz, xx, yy) => url.replace(DEM_RE, `/terrarium/${zz}/${xx}/${yy}.png`);
  for (let k = 1; k <= 4 && z - k >= 0; k++) {
    const pz = z - k, px = x >> k, py = y >> k, n = 1 << pz;
    if (!(await decodeDem(at(pz, px, py)))) continue;
    // the parent and its 8 neighbours, so edges interpolate across tile borders
    const tiles = await Promise.all([-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) =>
      py + dy < 0 || py + dy >= n ? null : decodeDem(at(pz, (((px + dx) % n) + n) % n, py + dy)))));
    const center = tiles[4];
    const get = (ix, iy) => {
      const tx = ix < 0 ? 0 : ix > 255 ? 2 : 1, ty = iy < 0 ? 0 : iy > 255 ? 2 : 1;
      const t = tiles[ty * 3 + tx];
      if (t) return t[(((iy % 256) + 256) % 256) * 256 + (((ix % 256) + 256) % 256)];
      return center[Math.min(255, Math.max(0, iy)) * 256 + Math.min(255, Math.max(0, ix))];
    };
    const s = 1 << k;
    const ox = ((x - (px << k)) * 256) / s, oy = ((y - (py << k)) * 256) / s;
    const img = new ImageData(256, 256);
    const d = img.data;
    for (let j = 0; j < 256; j++) {
      const fy = oy + (j + 0.5) / s - 0.5, y0 = Math.floor(fy), wy = fy - y0;
      for (let i = 0; i < 256; i++) {
        const fx = ox + (i + 0.5) / s - 0.5, x0 = Math.floor(fx), wx = fx - x0;
        const e = (get(x0, y0) * (1 - wx) + get(x0 + 1, y0) * wx) * (1 - wy) + (get(x0, y0 + 1) * (1 - wx) + get(x0 + 1, y0 + 1) * wx) * wy;
        const v = e + 32768, fl = Math.floor(v), o = (j * 256 + i) * 4;
        d[o] = fl >> 8; d[o + 1] = fl & 255; d[o + 2] = Math.floor((v - fl) * 256); d[o + 3] = 255;
      }
    }
    const c = new OffscreenCanvas(256, 256);
    c.getContext('2d').putImageData(img, 0, 0);
    const blob = await c.convertToBlob({ type: 'image/png' });
    return new Response(blob, { headers: { 'content-type': 'image/png', 'x-couloir': `from-z${pz}` } });
  }
  return null;
}

async function trim() {
  const c = await caches.open(BROWSE);
  const keys = await c.keys();
  const extra = keys.length - BROWSE_MAX;
  for (let i = 0; i < extra; i++) await c.delete(keys[i]);
}
