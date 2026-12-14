import maplibregl from 'maplibre-gl';

const worker = new Worker(new URL('./terrain.worker.ts', import.meta.url), { type: 'module' });
let seq = 0;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
worker.onmessage = (e) => {
  const p = pending.get(e.data.id);
  if (!p) return;
  pending.delete(e.data.id);
  if (e.data.error) p.reject(new Error(e.data.error));
  else p.resolve(e.data.result);
};
function call<T>(type: string, args: unknown): Promise<T> {
  const id = ++seq;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, type, args });
  });
}

export function configureTerrain(demUrl: string) {
  return call<boolean>('config', { demUrl });
}

export interface PointSample {
  elevation: number;
  slope: number;
  aspect: number;
  z: number;
}
export function sampleTerrain(lon: number, lat: number, zoom: number) {
  return call<PointSample | null>('sample', { lon, lat, zoom });
}

// terrain://{z}/{x}/{y}?mode=slope|aspect
export function registerTerrainProtocol() {
  maplibregl.addProtocol('terrain', async (params) => {
    const m = /^terrain:\/\/(\d+)\/(\d+)\/(\d+)\?mode=(\w+)/.exec(params.url);
    if (!m) throw new Error('bad terrain url ' + params.url);
    const data = await call<ArrayBuffer>('render', { z: +m[1], x: +m[2], y: +m[3], mode: m[4] });
    return { data };
  });
}
