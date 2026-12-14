// Route planner: tap to add points, drag them to adjust. Elevation and the
// steepest terrain the line crosses come from on-device terrain data, so
// planning works offline in any downloaded area.
import maplibregl from 'maplibre-gl';
import type { MapView } from './map';
import { emptyFC } from './map';
import { sampleMany } from './terrain';
import { haversine, computeStats, type Pt } from './tracks';

export interface PlanResult {
  distance: number;
  gain: number;
  loss: number;
  maxSlope: number | null;
  over30: number; // metres of the line crossing ≥30° terrain
  points: Pt[]; // densified, with elevation
  slopes: number[];
}

export class Planner {
  active = false;
  pts: [number, number][] = [];
  result: PlanResult | null = null;
  busy = false;
  onChange: () => void = () => {};
  private markers: maplibregl.Marker[] = [];
  private seq = 0;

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

  add(ll: [number, number]) {
    this.pts.push(ll);
    this.markers.push(this.makeMarker(ll));
    this.restyle();
    this.recompute();
  }

  undo() {
    this.pts.pop();
    this.markers.pop()?.remove();
    this.restyle();
    this.recompute();
  }

  clear() {
    this.pts = [];
    this.markers.forEach((m) => m.remove());
    this.markers = [];
    this.result = null;
    this.mv.setGeo('plan', emptyFC());
    this.onChange();
  }

  private makeMarker(ll: [number, number]) {
    const el = document.createElement('div');
    el.className = 'plan-vertex';
    const m = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(ll).addTo(this.mv.map);
    m.on('drag', () => {
      const i = this.markers.indexOf(m);
      const p = m.getLngLat();
      this.pts[i] = [p.lng, p.lat];
      this.drawLine();
    });
    m.on('dragend', () => this.recompute());
    return m;
  }

  private restyle() {
    this.markers.forEach((m, i) => {
      const el = m.getElement();
      el.classList.toggle('start', i === 0);
      el.classList.toggle('end', i > 0 && i === this.markers.length - 1);
    });
  }

  private drawLine() {
    this.mv.setGeo('plan', this.pts.length > 1
      ? { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: this.pts } }] }
      : emptyFC());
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
    const dense: [number, number][] = [this.pts[0]];
    let total = 0;
    for (let i = 1; i < this.pts.length; i++) total += haversine(this.pts[i - 1], this.pts[i]);
    const stepM = Math.max(15, total / 3000);
    for (let i = 1; i < this.pts.length; i++) {
      const a = this.pts[i - 1], b = this.pts[i];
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
