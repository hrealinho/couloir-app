// Route planner: tap to add points, drag them to adjust. With "Follow trails"
// on, each leg between two points is routed along paths: online with BRouter,
// offline with the OSM trail network saved with your offline areas. Elevation
// and the steepest terrain crossed come from on-device terrain data.
import maplibregl from 'maplibre-gl';
import type { MapView } from './map';
import { emptyFC } from './map';
import { sampleMany } from './terrain';
import { haversine, computeStats, type Pt } from './tracks';
import { routeTrail, type LL, type RouteSource } from './trails';

export type LegSource = RouteSource | 'line';

export interface PlanResult {
  distance: number;
  gain: number;
  loss: number;
  maxSlope: number | null;
  over30: number; // metres of the route crossing ≥30° terrain
  points: Pt[]; // densified, with elevation
  slopes: number[];
}

interface Leg {
  coords: LL[]; // from pts[i] to pts[i+1]
  source: LegSource;
  wanted: boolean; // was trail routing asked for (so "line" means it wasn't possible)
}

export class Planner {
  active = false;
  pts: LL[] = [];
  legs: Leg[] = [];
  followTrails = true;
  result: PlanResult | null = null;
  busy = false;
  routing = 0; // legs currently being routed
  onChange: () => void = () => {};
  private markers: maplibregl.Marker[] = [];
  private seq = 0;
  private legSeq: number[] = [];

  constructor(private mv: MapView) {}

  start() {
    this.active = true;
    this.mv.map.getCanvas().style.cursor = 'crosshair';
    this.onChange();
  }

  stop() {
    this.active = false;
    this.clear();
    this.mv.map.getCanvas().style.cursor = '';
    this.onChange();
  }

  add(ll: LL) {
    this.pts.push(ll);
    this.markers.push(this.makeMarker(ll));
    if (this.pts.length > 1) {
      const i = this.pts.length - 2;
      this.legs.push(straight(this.pts[i], ll, this.followTrails));
      this.routeLeg(i);
    }
    this.restyle();
    this.recompute();
  }

  undo() {
    this.pts.pop();
    this.markers.pop()?.remove();
    this.legs.pop();
    this.legSeq.length = this.legs.length;
    this.restyle();
    this.recompute();
  }

  clear() {
    this.pts = [];
    this.legs = [];
    this.legSeq = [];
    this.markers.forEach((m) => m.remove());
    this.markers = [];
    this.result = null;
    this.routing = 0;
    this.mv.setGeo('plan', emptyFC());
    this.onChange();
  }

  // Toggle trail-following for legs added from now on, and re-route existing ones.
  setFollowTrails(on: boolean) {
    this.followTrails = on;
    this.legs.forEach((_, i) => {
      this.legs[i] = straight(this.pts[i], this.pts[i + 1], on);
      if (on) this.routeLeg(i);
    });
    this.recompute();
  }

  // Summary of how the legs were made, for the panel.
  sources(): Set<LegSource | 'line-wanted'> {
    const s = new Set<LegSource | 'line-wanted'>();
    for (const l of this.legs) s.add(l.source === 'line' && l.wanted ? 'line-wanted' : l.source);
    return s;
  }

  private async routeLeg(i: number) {
    const leg = this.legs[i];
    if (!leg?.wanted) return;
    const token = (this.legSeq[i] = (this.legSeq[i] ?? 0) + 1);
    const a = this.pts[i], b = this.pts[i + 1];
    this.routing++;
    this.onChange();
    const r = await routeTrail(a, b).catch(() => null);
    this.routing = Math.max(0, this.routing - 1);
    // ignore if this leg changed (dragged, undone, toggled) while routing
    if (this.legSeq[i] !== token || this.legs[i] !== leg) { this.onChange(); return; }
    if (r) this.legs[i] = { coords: r.coords, source: r.source, wanted: true };
    this.recompute();
  }

  private makeMarker(ll: LL) {
    const el = document.createElement('div');
    el.className = 'plan-vertex';
    const m = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(ll).addTo(this.mv.map);
    const adjacent = (i: number) => [i - 1, i].filter((k) => k >= 0 && k < this.legs.length);
    m.on('drag', () => {
      const i = this.markers.indexOf(m);
      const p = m.getLngLat();
      this.pts[i] = [p.lng, p.lat];
      // straight lines while dragging; routed again on release
      for (const k of adjacent(i)) this.legs[k] = straight(this.pts[k], this.pts[k + 1], this.followTrails);
      this.drawLine();
    });
    m.on('dragend', () => {
      const i = this.markers.indexOf(m);
      for (const k of adjacent(i)) this.routeLeg(k);
      this.recompute();
    });
    return m;
  }

  private restyle() {
    this.markers.forEach((m, i) => {
      const el = m.getElement();
      el.classList.toggle('start', i === 0);
      el.classList.toggle('end', i > 0 && i === this.markers.length - 1);
    });
  }

  path(): LL[] {
    const out: LL[] = this.pts.length ? [this.pts[0]] : [];
    for (const l of this.legs) out.push(...l.coords.slice(1));
    return out;
  }

  private drawLine() {
    const features: GeoJSON.Feature[] = this.legs.map((l) => ({
      type: 'Feature',
      properties: { source: l.source },
      geometry: { type: 'LineString', coordinates: l.coords },
    }));
    this.mv.setGeo('plan', { type: 'FeatureCollection', features });
  }

  private async recompute() {
    this.drawLine();
    const seq = ++this.seq;
    if (this.pts.length < 2) {
      this.result = null;
      this.onChange();
      return;
    }
    this.busy = true;
    this.onChange();
    // Densify every ~15 m (capped) so elevation and slope follow the terrain.
    const path = this.path();
    let total = 0;
    for (let i = 1; i < path.length; i++) total += haversine(path[i - 1], path[i]);
    const stepM = Math.max(15, total / 3000);
    const dense: LL[] = [path[0]];
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      const n = Math.max(1, Math.ceil(haversine(a, b) / stepM));
      for (let k = 1; k <= n; k++) dense.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
    }
    const { ele, slope } = await sampleMany(dense, 14);
    if (seq !== this.seq) return;
    const points: Pt[] = dense.map((p, i) => [p[0], p[1], Number.isFinite(ele[i]) ? Math.round(ele[i] * 10) / 10 : null, null]);
    const st = computeStats([points]);
    let maxSlope: number | null = null;
    let over30 = 0;
    for (let i = 0; i < slope.length; i++) {
      if (!Number.isFinite(slope[i])) continue;
      maxSlope = maxSlope == null ? slope[i] : Math.max(maxSlope, slope[i]);
      if (i > 0 && slope[i] >= 30) over30 += haversine(dense[i - 1], dense[i]);
    }
    this.result = { distance: st.distance, gain: st.gain, loss: st.loss, maxSlope, over30, points, slopes: slope };
    this.busy = false;
    this.onChange();
  }
}

function straight(a: LL, b: LL, wanted: boolean): Leg {
  return { coords: [a, b], source: 'line', wanted };
}
