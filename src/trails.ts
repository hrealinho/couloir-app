// Trail-following route planning.
//
//  - Online: BRouter (brouter.de), an OpenStreetMap router with hiking profiles.
//  - Offline (or if BRouter fails): our own A* search over the OSM path network
//    that was saved with each offline area (fetched from the Overpass API when
//    the area was downloaded).
//  - Neither available: the caller falls back to a straight line.
import { getAll, put, del } from './db';
import { haversine } from './tracks';
import type { BBox } from './offline';

export type LL = [number, number]; // lon, lat
export type RouteSource = 'brouter' | 'osm';

// ---------------------------------------------------------------- storage

// Compact per-area storage: each way is its OSM node ids, a flat lon/lat list,
// and a cost factor (how much we prefer walking on it; 1 = trail).
export interface TrailWay { n: number[]; c: number[]; f: number }
export interface TrailData { id: string; bbox: BBox; ways: TrailWay[]; fetchedAt: number }

const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];

// Ways a person on foot or skis can use. Motorways etc. are left out.
const HIGHWAYS =
  'path|footway|track|bridleway|steps|pedestrian|cycleway|living_street|residential|unclassified|service|road|tertiary|tertiary_link|secondary|secondary_link';

function costFactor(t: Record<string, string>): number | null {
  if (t['piste:type']) return 1; // ski touring / nordic / hiking pistes
  if (/^(private|no)$/.test(t.access ?? '') && !/^(yes|designated|permissive)$/.test(t.foot ?? '')) return null;
  if (t.foot === 'no') return null;
  const h = t.highway;
  if (/^(path|footway|track|bridleway|pedestrian)$/.test(h)) return 1;
  if (h === 'steps') return 1.2;
  if (/^(living_street|residential|unclassified|service|road|cycleway)$/.test(h)) return 1.15;
  return 1.4; // bigger roads: usable, but not preferred
}

export async function downloadTrails(id: string, bbox: BBox, signal?: AbortSignal): Promise<TrailData> {
  // a little margin so routes near the edge still find their way out
  const mx = (bbox[2] - bbox[0]) * 0.05, my = (bbox[3] - bbox[1]) * 0.05;
  const b = `${(bbox[1] - my).toFixed(5)},${(bbox[0] - mx).toFixed(5)},${(bbox[3] + my).toFixed(5)},${(bbox[2] + mx).toFixed(5)}`;
  const q = `[out:json][timeout:90];(way["highway"~"^(${HIGHWAYS})$"](${b});way["piste:type"~"^(skitour|nordic|hike)$"](${b}););out geom qt;`;
  let lastErr: unknown;
  for (const url of OVERPASS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(q),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        signal,
      });
      if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
      const json = await res.json();
      const data = parseOverpass(id, bbox, json);
      await put('trails', data);
      invalidateGraph();
      return data;
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Couldn’t reach the OpenStreetMap trail server');
}

export function parseOverpass(id: string, bbox: BBox, json: any): TrailData {
  const ways: TrailWay[] = [];
  for (const el of json?.elements ?? []) {
    if (el.type !== 'way' || !el.nodes || !el.geometry || el.nodes.length !== el.geometry.length) continue;
    const f = costFactor(el.tags ?? {});
    if (f == null) continue;
    const c: number[] = [];
    for (const g of el.geometry) c.push(+g.lon.toFixed(6), +g.lat.toFixed(6));
    ways.push({ n: el.nodes, c, f });
  }
  return { id, bbox, ways, fetchedAt: Date.now() };
}

export async function deleteTrails(id: string) {
  await del('trails', id);
  invalidateGraph();
}

// ---------------------------------------------------------------- graph

interface Graph {
  lon: Float64Array;
  lat: Float64Array;
  adj: number[][]; // [neighbour, cost, neighbour, cost, ...] per node
  segs: Int32Array; // pairs of node indexes, for snapping
}

let all: TrailData[] | null = null;
const graphCache = new Map<string, Graph>();
function invalidateGraph() {
  all = null;
  graphCache.clear();
}

async function graphFor(a: LL, b: LL): Promise<Graph | null> {
  all ??= await getAll<TrailData>('trails');
  const inside = (p: LL, bb: BBox) => p[0] >= bb[0] && p[0] <= bb[2] && p[1] >= bb[1] && p[1] <= bb[3];
  const pad = (bb: BBox): BBox => { const m = 0.01; return [bb[0] - m, bb[1] - m, bb[2] + m, bb[3] + m]; };
  const areas = all.filter((t) => inside(a, pad(t.bbox)) || inside(b, pad(t.bbox)));
  if (!areas.length) return null;
  const key = areas.map((t) => t.id).sort().join(',');
  let g = graphCache.get(key);
  if (!g) {
    g = buildGraph(areas);
    graphCache.clear(); // keep memory bounded: one graph at a time
    graphCache.set(key, g);
  }
  return g;
}

export function buildGraph(areas: TrailData[]): Graph {
  const index = new Map<number, number>();
  const lon: number[] = [], lat: number[] = [], adj: number[][] = [], segs: number[] = [];
  const idx = (osmId: number, x: number, y: number) => {
    let i = index.get(osmId);
    if (i === undefined) {
      i = lon.length;
      index.set(osmId, i);
      lon.push(x); lat.push(y); adj.push([]);
    }
    return i;
  };
  const seen = new Set<string>();
  for (const area of areas)
    for (const w of area.ways) {
      for (let k = 1; k < w.n.length; k++) {
        const key = w.n[k - 1] < w.n[k] ? `${w.n[k - 1]}-${w.n[k]}` : `${w.n[k]}-${w.n[k - 1]}`;
        if (seen.has(key)) continue; // same way stored by two overlapping areas
        seen.add(key);
        const i = idx(w.n[k - 1], w.c[2 * k - 2], w.c[2 * k - 1]);
        const j = idx(w.n[k], w.c[2 * k], w.c[2 * k + 1]);
        const cost = haversine([lon[i], lat[i]], [lon[j], lat[j]]) * w.f;
        adj[i].push(j, cost);
        adj[j].push(i, cost);
        segs.push(i, j);
      }
    }
  return { lon: Float64Array.from(lon), lat: Float64Array.from(lat), adj, segs: Int32Array.from(segs) };
}

// Nearest point on any trail segment to p (within maxM metres).
function snap(g: Graph, p: LL, maxM: number) {
  const kx = 111320 * Math.cos((p[1] * Math.PI) / 180), ky = 110540; // metres per degree here
  let best: { i: number; j: number; t: number; d: number } | null = null;
  for (let s = 0; s < g.segs.length; s += 2) {
    const i = g.segs[s], j = g.segs[s + 1];
    const ax = (g.lon[i] - p[0]) * kx, ay = (g.lat[i] - p[1]) * ky;
    const bx = (g.lon[j] - p[0]) * kx, by = (g.lat[j] - p[1]) * ky;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d <= maxM && (!best || d < best.d)) best = { i, j, t, d };
  }
  if (!best) return null;
  const pt: LL = [g.lon[best.i] + best.t * (g.lon[best.j] - g.lon[best.i]), g.lat[best.i] + best.t * (g.lat[best.j] - g.lat[best.i])];
  return { ...best, pt };
}

// Binary min-heap keyed by priority.
class Heap {
  private k: number[] = [];
  private v: number[] = [];
  get size() { return this.k.length; }
  push(key: number, val: number) {
    const k = this.k, v = this.v;
    let i = k.length;
    k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= k[i]) break;
      [k[p], k[i]] = [k[i], k[p]]; [v[p], v[i]] = [v[i], v[p]];
      i = p;
    }
  }
  pop(): number {
    const k = this.k, v = this.v;
    const top = v[0];
    const lk = k.pop()!, lv = v.pop()!;
    if (k.length) {
      k[0] = lk; v[0] = lv;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < k.length && k[l] < k[m]) m = l;
        if (r < k.length && k[r] < k[m]) m = r;
        if (m === i) break;
        [k[m], k[i]] = [k[i], k[m]]; [v[m], v[i]] = [v[i], v[m]];
        i = m;
      }
    }
    return top;
  }
}

const SNAP_M = 300; // how far a tapped point may be from a trail

// A* on the stored OSM network. Returns the path including short connectors
// from the tapped points to the trail, or null if there's no trail route.
export async function routeOffline(a: LL, b: LL): Promise<LL[] | null> {
  const g = await graphFor(a, b);
  if (!g) return null;
  return routeOnGraph(g, a, b);
}

export function routeOnGraph(g: Graph, a: LL, b: LL): LL[] | null {
  const sa = snap(g, a, SNAP_M), sb = snap(g, b, SNAP_M);
  if (!sa || !sb) return null;
  // Same segment: just walk along it.
  if ((sa.i === sb.i && sa.j === sb.j) || (sa.i === sb.j && sa.j === sb.i)) return [a, sa.pt, sb.pt, b];
  const N = g.lon.length;
  const S = N, T = N + 1; // virtual start / end nodes on the snapped segments
  const nodeLL = (i: number): LL => (i === S ? sa.pt : i === T ? sb.pt : [g.lon[i], g.lat[i]]);
  const dist = new Map<number, number>();
  const prev = new Map<number, number>();
  const heap = new Heap();
  const h = (i: number) => haversine(nodeLL(i), sb.pt);
  // edges out of the virtual start
  const startEdges: [number, number][] = [
    [sa.i, haversine(sa.pt, [g.lon[sa.i], g.lat[sa.i]])],
    [sa.j, haversine(sa.pt, [g.lon[sa.j], g.lat[sa.j]])],
  ];
  const endOf = new Map<number, number>([
    [sb.i, haversine(sb.pt, [g.lon[sb.i], g.lat[sb.i]])],
    [sb.j, haversine(sb.pt, [g.lon[sb.j], g.lat[sb.j]])],
  ]);
  dist.set(S, 0);
  heap.push(h(S), S);
  const closed = new Set<number>();
  let iterations = 0;
  while (heap.size) {
    const u = heap.pop();
    if (u === T) break;
    if (closed.has(u)) continue;
    closed.add(u);
    if (++iterations > 400000) return null; // safety valve
    const du = dist.get(u)!;
    const edges: number[] = u === S ? startEdges.flat() : g.adj[u];
    for (let e = 0; e < edges.length; e += 2) {
      const v = edges[e], nd = du + edges[e + 1];
      if (nd < (dist.get(v) ?? Infinity)) {
        dist.set(v, nd); prev.set(v, u);
        heap.push(nd + h(v), v);
      }
    }
    const toEnd = u === S ? undefined : endOf.get(u);
    if (toEnd !== undefined) {
      const nd = du + toEnd;
      if (nd < (dist.get(T) ?? Infinity)) {
        dist.set(T, nd); prev.set(T, u);
        heap.push(nd, T);
      }
    }
  }
  if (!prev.has(T)) return null;
  const path: LL[] = [];
  for (let v: number | undefined = T; v !== undefined; v = prev.get(v)) path.push(nodeLL(v));
  path.reverse();
  return [a, ...path, b];
}

// ---------------------------------------------------------------- online

export async function routeBRouter(a: LL, b: LL, timeoutMs = 9000): Promise<LL[]> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const url = `https://brouter.de/brouter?lonlats=${a[0].toFixed(6)},${a[1].toFixed(6)}|${b[0].toFixed(6)},${b[1].toFixed(6)}&profile=hiking-mountain&alternativeidx=0&format=geojson`;
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`BRouter ${res.status}`);
    const json = await res.json();
    const coords: number[][] = json?.features?.[0]?.geometry?.coordinates;
    if (!coords?.length) throw new Error('BRouter returned no route');
    return [a, ...coords.map((c) => [c[0], c[1]] as LL), b];
  } finally {
    clearTimeout(timer);
  }
}

// Online first, then offline OSM data; null means "no trail route available".
export async function routeTrail(a: LL, b: LL): Promise<{ coords: LL[]; source: RouteSource } | null> {
  if (navigator.onLine) {
    try {
      return { coords: await routeBRouter(a, b), source: 'brouter' };
    } catch {
      /* no signal after all, server down, or no route: try offline data */
    }
  }
  const off = await routeOffline(a, b).catch(() => null);
  return off ? { coords: off, source: 'osm' } : null;
}
