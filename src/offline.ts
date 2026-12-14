// Offline region downloads. Tiles are stored in Cache Storage under their
// exact URL; the service worker answers map requests from there first.
import { tileUrl } from './sources';
import { del, put } from './db';

export const OFFLINE_CACHE = 'tiles-offline';
export const BROWSE_CACHE = 'tiles-browse';

export type BBox = [number, number, number, number]; // w, s, e, n

export interface Region {
  id: string;
  name: string;
  bbox: BBox;
  maxzoom: number;
  layers: string[];
  urls: string[];
  done: number;
  failed: number;
  unreachable?: string[]; // hosts that never answered
  wantTrails?: boolean; // also save the OSM trail network (offline route planning)
  trails?: { ways: number; nodes: number }; // set once trail data is stored
  bytes: number;
  createdAt: number;
  complete: boolean;
}

export interface LayerPlan {
  name: string;
  template: string;
  minzoom: number;
  maxzoom: number;
  buffer: number; // extra tiles around the bbox (terrain needs neighbours for slope)
}

function lon2x(lon: number, z: number) {
  return Math.floor(((lon + 180) / 360) * (1 << z));
}
function lat2y(lat: number, z: number) {
  const r = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * (1 << z));
}

// Keep the box on the real world (a zoomed-out view can extend past ±180°).
export function clampBBox(b: BBox): BBox {
  return [Math.max(-180, b[0]), Math.max(-85.05, b[1]), Math.min(180, b[2]), Math.min(85.05, b[3])];
}

// Tile count without listing tiles: cheap even for a whole continent.
export function countTiles(bbox: BBox, layers: LayerPlan[]): number {
  bbox = clampBBox(bbox);
  let total = 0;
  for (const l of layers)
    for (let z = l.minzoom; z <= l.maxzoom; z++) {
      const n = 1 << z;
      const xs = Math.min(n, lon2x(bbox[2], z) - lon2x(bbox[0], z) + 1 + 2 * l.buffer);
      const ys = Math.min(n, lat2y(bbox[1], z) - lat2y(bbox[3], z) + 1 + 2 * l.buffer);
      total += xs * ys;
    }
  return total;
}

// Only call after countTiles() says the area is a sensible size.
export function planUrls(bbox: BBox, layers: LayerPlan[]): string[] {
  bbox = clampBBox(bbox);
  const out = new Set<string>();
  for (const l of layers) {
    for (let z = l.minzoom; z <= l.maxzoom; z++) {
      const n = 1 << z;
      const x0 = lon2x(bbox[0], z) - l.buffer, x1 = lon2x(bbox[2], z) + l.buffer;
      const y0 = Math.max(0, lat2y(bbox[3], z) - l.buffer), y1 = Math.min(n - 1, lat2y(bbox[1], z) + l.buffer);
      for (let x = x0; x <= x1; x++)
        for (let y = y0; y <= y1; y++) out.add(tileUrl(l.template, z, ((x % n) + n) % n, y));
    }
  }
  return [...out];
}

export async function downloadRegion(
  region: Region,
  onProgress: (r: Region) => void,
  signal: AbortSignal,
): Promise<Region> {
  const offline = await caches.open(OFFLINE_CACHE);
  const browse = await caches.open(BROWSE_CACHE);
  let next = 0;
  let lastSave = Date.now();
  region.done = 0;
  region.failed = 0;
  region.bytes = 0;

  // Give up on a server that never answers instead of retrying every tile.
  const hostOk = new Map<string, number>();
  const hostFail = new Map<string, number>();
  const dead = new Set<string>();

  const one = async (url: string) => {
    const host = new URL(url).host;
    if (dead.has(host)) { region.failed++; return; }
    if (await offline.match(url, { ignoreVary: true })) return;
    const seen = await browse.match(url, { ignoreVary: true });
    if (seen) {
      await offline.put(url, seen);
      return;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal.aborted) return;
      try {
        // cache:'no-store' tells our service worker not to also keep a copy in the browse cache
        const res = await fetch(url, { cache: 'no-store', signal });
        if (res.status === 404 || res.status === 204) return; // genuinely no tile (e.g. ocean)
        if (!res.ok) throw new Error(String(res.status));
        const blob = await res.blob();
        region.bytes += blob.size;
        await offline.put(url, new Response(blob, { headers: { 'content-type': res.headers.get('content-type') || 'image/png' } }));
        hostOk.set(host, (hostOk.get(host) ?? 0) + 1);
        return;
      } catch (e) {
        if (signal.aborted) return;
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    region.failed++;
    hostFail.set(host, (hostFail.get(host) ?? 0) + 1);
    if (!hostOk.get(host) && hostFail.get(host)! >= 12) dead.add(host);
  };

  const worker = async () => {
    while (next < region.urls.length && !signal.aborted) {
      const url = region.urls[next++];
      await one(url);
      region.done++;
      onProgress(region);
      if (Date.now() - lastSave > 3000) {
        lastSave = Date.now();
        await put('regions', region);
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  region.unreachable = [...dead];
  region.complete = !signal.aborted && region.done >= region.urls.length && region.failed === 0;
  await put('regions', region);
  return region;
}

export async function deleteRegion(region: Region, others: Region[]) {
  const keep = new Set<string>();
  for (const r of others) if (r.id !== region.id) r.urls.forEach((u) => keep.add(u));
  const offline = await caches.open(OFFLINE_CACHE);
  await Promise.all(region.urls.filter((u) => !keep.has(u)).map((u) => offline.delete(u)));
  await del('regions', region.id);
}

export async function storageInfo() {
  const est = await navigator.storage?.estimate?.();
  const persisted = await navigator.storage?.persisted?.();
  return { usage: est?.usage ?? 0, quota: est?.quota ?? 0, persisted: !!persisted };
}

export async function clearBrowseCache() {
  await caches.delete(BROWSE_CACHE);
}
