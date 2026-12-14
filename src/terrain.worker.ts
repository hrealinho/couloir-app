/// <reference lib="webworker" />
// Computes slope-angle and aspect tiles, and samples a single point, from
// Terrarium elevation tiles. The tiles are fetched normally, so the service
// worker answers them from the offline cache when there is no signal.
import { SLOPE_CLASSES, ASPECT_COLORS, tileUrl, DEFAULT_DEM_URL, DEM_MAXZOOM } from './sources';

declare const self: DedicatedWorkerGlobalScope;

const SIZE = 256;
let demUrl = DEFAULT_DEM_URL;

// Small LRU of decoded elevation grids (keyed z/x/y).
const cache = new Map<string, Promise<Float32Array | null>>();
const CACHE_MAX = 96;

function loadDem(z: number, x: number, y: number): Promise<Float32Array | null> {
  const n = 1 << z;
  if (y < 0 || y >= n) return Promise.resolve(null);
  x = ((x % n) + n) % n;
  const key = `${z}/${x}/${y}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const p = (async () => {
    try {
      const res = await fetch(tileUrl(demUrl, z, x, y));
      if (!res.ok) return null;
      const bmp = await createImageBitmap(await res.blob(), {
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none',
      });
      const c = new OffscreenCanvas(SIZE, SIZE);
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(bmp, 0, 0, SIZE, SIZE);
      const px = ctx.getImageData(0, 0, SIZE, SIZE).data;
      const out = new Float32Array(SIZE * SIZE);
      for (let i = 0; i < out.length; i++) {
        out[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
      }
      return out;
    } catch {
      return null;
    }
  })();
  cache.set(key, p);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  // Don't keep failures around: the tile may become available (e.g. back online).
  p.then((v) => {
    if (!v && cache.get(key) === p) cache.delete(key);
  });
  return p;
}

// Build a (SIZE+2)^2 elevation grid: the tile plus a one-pixel border from its
// neighbours, so slopes at tile edges are correct (missing neighbours are
// edge-clamped).
//
// At high zoom the elevation tiles are upsampled from ~10 m source data, which
// leaves small terraces that show up as stripes along the contours. A light
// box blur, about as wide as the source data's own spacing, removes them
// without flattening real terrain features.
async function paddedGrid(z: number, x: number, y: number): Promise<Float32Array | null> {
  const tiles = await Promise.all(
    [-1, 0, 1].flatMap((dy) => [-1, 0, 1].map((dx) => loadDem(z, x + dx, y + dy))),
  );
  const center = tiles[4];
  if (!center) return null;
  const lat = tileLat(z, (y + 0.5) * SIZE);
  const pxM = (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (SIZE * (1 << z));
  const r = Math.max(0, Math.min(2, Math.round(10 / (2 * pxM))));
  const P = 1 + r;
  const RW = SIZE + 2 * P;
  const raw = new Float32Array(RW * RW);
  for (let gy = 0; gy < RW; gy++) {
    for (let gx = 0; gx < RW; gx++) {
      let px = gx - P;
      let py = gy - P;
      let tx = 1;
      let ty = 1;
      if (px < 0) { tx = 0; px += SIZE; } else if (px >= SIZE) { tx = 2; px -= SIZE; }
      if (py < 0) { ty = 0; py += SIZE; } else if (py >= SIZE) { ty = 2; py -= SIZE; }
      const t = tiles[ty * 3 + tx];
      if (t) {
        raw[gy * RW + gx] = t[py * SIZE + px];
      } else {
        const cx = Math.min(SIZE - 1, Math.max(0, gx - P));
        const cy = Math.min(SIZE - 1, Math.max(0, gy - P));
        raw[gy * RW + gx] = center[cy * SIZE + cx];
      }
    }
  }
  const W = SIZE + 2;
  if (r === 0) {
    const g = new Float32Array(W * W);
    for (let gy = 0; gy < W; gy++) g.set(raw.subarray(gy * RW, gy * RW + W), gy * W);
    return g;
  }
  // separable box blur, radius r
  const tmp = new Float32Array(RW * W);
  const n = 2 * r + 1;
  for (let gy = 0; gy < RW; gy++)
    for (let gx = 0; gx < W; gx++) {
      let sum = 0;
      for (let k = 0; k < n; k++) sum += raw[gy * RW + gx + k];
      tmp[gy * W + gx] = sum / n;
    }
  const g = new Float32Array(W * W);
  for (let gy = 0; gy < W; gy++)
    for (let gx = 0; gx < W; gx++) {
      let sum = 0;
      for (let k = 0; k < n; k++) sum += tmp[(gy + k) * W + gx];
      g[gy * W + gx] = sum / n;
    }
  return g;
}

function tileLat(z: number, yPix: number): number {
  const n = Math.PI - (2 * Math.PI * yPix) / (SIZE * (1 << z));
  return (180 / Math.PI) * Math.atan(Math.sinh(n));
}

// Horn's method at grid cell (gx, gy). Returns [slopeDeg, aspectDeg].
function slopeAspect(g: Float32Array, gx: number, gy: number, cell: number): [number, number] {
  const W = SIZE + 2;
  const a = g[(gy - 1) * W + gx - 1], b = g[(gy - 1) * W + gx], c = g[(gy - 1) * W + gx + 1];
  const d = g[gy * W + gx - 1], f = g[gy * W + gx + 1];
  const gg = g[(gy + 1) * W + gx - 1], h = g[(gy + 1) * W + gx], i = g[(gy + 1) * W + gx + 1];
  const dzdx = (c + 2 * f + i - (a + 2 * d + gg)) / (8 * cell);
  const dzdy = (gg + 2 * h + i - (a + 2 * b + c)) / (8 * cell); // +y = south
  const slope = (Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI;
  let aspect = (Math.atan2(-dzdx, dzdy) * 180) / Math.PI; // direction the slope faces
  if (aspect < 0) aspect += 360;
  return [slope, aspect];
}

function cellSize(z: number, gyPix: number): number {
  const lat = tileLat(z, gyPix);
  return (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (SIZE * (1 << z));
}

async function renderTile(z: number, x: number, y: number, mode: string): Promise<ArrayBuffer> {
  const img = new ImageData(SIZE, SIZE);
  const g = await paddedGrid(z, x, y);
  if (g) {
    const px = img.data;
    for (let row = 0; row < SIZE; row++) {
      const cell = cellSize(z, y * SIZE + row + 0.5);
      for (let col = 0; col < SIZE; col++) {
        const [s, asp] = slopeAspect(g, col + 1, row + 1, cell);
        const o = (row * SIZE + col) * 4;
        if (mode === 'aspect') {
          if (s < 20) continue;
          const [r, gr, bl] = ASPECT_COLORS[Math.round(asp / 45) % 8];
          px[o] = r; px[o + 1] = gr; px[o + 2] = bl; px[o + 3] = 170;
        } else {
          for (const k of SLOPE_CLASSES) {
            if (s >= k.min && s < k.max) {
              px[o] = k.color[0]; px[o + 1] = k.color[1]; px[o + 2] = k.color[2]; px[o + 3] = k.color[3];
              break;
            }
          }
        }
      }
    }
  }
  const c = new OffscreenCanvas(SIZE, SIZE);
  c.getContext('2d')!.putImageData(img, 0, 0);
  const blob = await c.convertToBlob({ type: 'image/png' });
  return blob.arrayBuffer();
}

async function sample(lon: number, lat: number, zoom: number) {
  const z = Math.max(0, Math.min(DEM_MAXZOOM, Math.floor(zoom)));
  const n = 1 << z;
  const fx = ((lon + 180) / 360) * n;
  const latR = (lat * Math.PI) / 180;
  const fy = ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n;
  const x = Math.floor(fx), y = Math.floor(fy);
  const g = await paddedGrid(z, x, y);
  if (!g) return null;
  const col = Math.min(SIZE - 1, Math.floor((fx - x) * SIZE));
  const row = Math.min(SIZE - 1, Math.floor((fy - y) * SIZE));
  const [slope, aspect] = slopeAspect(g, col + 1, row + 1, cellSize(z, y * SIZE + row + 0.5));
  return { elevation: g[(row + 1) * (SIZE + 2) + col + 1], slope, aspect, z };
}

self.onmessage = async (e: MessageEvent) => {
  const { id, type, args } = e.data;
  try {
    if (type === 'config') {
      demUrl = args.demUrl || DEFAULT_DEM_URL;
      cache.clear();
      self.postMessage({ id, result: true });
    } else if (type === 'render') {
      const buf = await renderTile(args.z, args.x, args.y, args.mode);
      self.postMessage({ id, result: buf }, [buf]);
    } else if (type === 'sample') {
      self.postMessage({ id, result: await sample(args.lon, args.lat, args.zoom) });
    } else if (type === 'sampleMany') {
      // [[lon, lat], ...] -> Float32Array [ele0, slope0, ele1, slope1, ...] (NaN = no data)
      const pts: [number, number][] = args.points;
      const out = new Float32Array(pts.length * 2).fill(NaN);
      for (let i = 0; i < pts.length; i++) {
        const r = await sample(pts[i][0], pts[i][1], args.zoom);
        if (r) { out[i * 2] = r.elevation; out[i * 2 + 1] = r.slope; }
      }
      self.postMessage({ id, result: out }, [out.buffer]);
    } else if (type === 'caps') {
      self.postMessage({ id, result: typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap !== 'undefined' });
    }
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
