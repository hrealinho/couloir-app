import maplibregl, { type StyleSpecification, type GeoJSONSource } from 'maplibre-gl';
import mlcontour from 'maplibre-contour';
import { Protocol, PMTiles, FileSource } from 'pmtiles';
import { BASEMAPS, PISTES, DEM_MAXZOOM, type RasterSourceDef } from './sources';
import { registerTerrainProtocol } from './terrain';
import type { Track } from './tracks';

export interface MapFile {
  id: string;
  name: string;
  blob: Blob;
  minzoom: number;
  maxzoom: number;
  bounds?: [number, number, number, number];
  tileSize: number;
  createdAt: number;
  size: number;
}

export interface LayerState {
  basemap: string; // basemap id, 'custom', or 'file:<id>'
  winter: boolean;
  hillshade: boolean;
  slope: boolean;
  slopeOpacity: number;
  aspect: boolean;
  contours: boolean;
  pistes: boolean;
  terrain3d: boolean;
  units: 'metric' | 'imperial';
}

export const DEFAULT_LAYERS: LayerState = {
  basemap: 'opentopo',
  winter: false,
  hillshade: true,
  slope: false,
  slopeOpacity: 0.6,
  aspect: false,
  contours: false,
  pistes: false,
  terrain3d: false,
  units: 'metric',
};

const pmProtocol = new Protocol();
maplibregl.addProtocol('pmtiles', pmProtocol.tile);
registerTerrainProtocol();

export function registerMapFile(f: MapFile) {
  pmProtocol.add(new PMTiles(new FileSource(new File([f.blob], f.id))));
}

export async function inspectPmtiles(file: File) {
  const pm = new PMTiles(new FileSource(file));
  const h = await pm.getHeader();
  // tileType: 1 = vector (MVT), 2 = png, 3 = jpeg, 4 = webp, 5 = avif
  if (h.tileType === 1) throw new Error('This is a vector PMTiles file; only raster PMTiles (png/jpg/webp) are supported for now.');
  return {
    minzoom: h.minZoom,
    maxzoom: h.maxZoom,
    bounds: [h.minLon, h.minLat, h.maxLon, h.maxLat] as [number, number, number, number],
  };
}

function glyphsUrl() {
  return location.href.replace(/[?#].*$/, '').replace(/[^/]*$/, '') + 'fonts/{fontstack}/{range}.pbf';
}

export class MapView {
  map: maplibregl.Map;
  demSource: any;
  state: LayerState;
  demUrl: string;
  customBasemap: string;
  files: MapFile[] = [];
  ready: Promise<void>;

  constructor(container: HTMLElement, state: LayerState, demUrl: string, customBasemap: string, view?: { center: [number, number]; zoom: number }) {
    this.state = state;
    this.demUrl = demUrl;
    this.customBasemap = customBasemap;
    this.demSource = new mlcontour.DemSource({
      url: demUrl,
      encoding: 'terrarium',
      maxzoom: DEM_MAXZOOM,
      worker: true,
      cacheSize: 100,
      timeoutMs: 15000,
    });
    this.demSource.setupMaplibre(maplibregl);

    const style: StyleSpecification = {
      version: 8,
      glyphs: glyphsUrl(),
      sources: {
        dem: { type: 'raster-dem', tiles: [demUrl], encoding: 'terrarium', tileSize: 256, maxzoom: DEM_MAXZOOM },
        slope: { type: 'raster', tiles: ['terrain://{z}/{x}/{y}?mode=slope'], tileSize: 256, maxzoom: DEM_MAXZOOM },
        aspect: { type: 'raster', tiles: ['terrain://{z}/{x}/{y}?mode=aspect'], tileSize: 256, maxzoom: DEM_MAXZOOM },
        contours: {
          type: 'vector',
          tiles: [
            this.demSource.contourProtocolUrl({
              multiplier: state.units === 'imperial' ? 3.28084 : 1,
              thresholds: state.units === 'imperial'
                ? { 11: [200, 1000], 12: [100, 500], 13: [100, 500], 14: [40, 200], 15: [40, 200] }
                : { 11: [100, 500], 12: [50, 250], 13: [50, 250], 14: [20, 100], 15: [10, 50] },
              contourLayer: 'contours',
              elevationKey: 'ele',
              levelKey: 'level',
            }),
          ],
          maxzoom: DEM_MAXZOOM,
        },
        pistes: rasterSource(PISTES),
        tracks: { type: 'geojson', data: emptyFC() },
        waypoints: { type: 'geojson', data: emptyFC() },
        recording: { type: 'geojson', data: emptyFC() },
        regions: { type: 'geojson', data: emptyFC() },
        cursor: { type: 'geojson', data: emptyFC() },
        plan: { type: 'geojson', data: emptyFC() },
        nav: { type: 'geojson', data: emptyFC() },
      },
      layers: [
        { id: 'background', type: 'background', paint: { 'background-color': '#f2efe9' } },
        {
          id: 'hillshade', type: 'hillshade', source: 'dem',
          paint: { 'hillshade-exaggeration': 0.35, 'hillshade-shadow-color': '#3d3d3d', 'hillshade-highlight-color': '#ffffff' },
        },
        { id: 'aspect', type: 'raster', source: 'aspect', paint: { 'raster-opacity': 0.55, 'raster-resampling': 'linear' } },
        { id: 'slope', type: 'raster', source: 'slope', paint: { 'raster-opacity': 0.6, 'raster-resampling': 'linear' } },
        {
          id: 'contour-lines', type: 'line', source: 'contours', 'source-layer': 'contours',
          paint: { 'line-color': '#8a5a2b', 'line-opacity': 0.7, 'line-width': ['match', ['get', 'level'], 1, 1.1, 0.5] },
        },
        {
          id: 'contour-labels', type: 'symbol', source: 'contours', 'source-layer': 'contours',
          filter: ['>', ['get', 'level'], 0],
          layout: {
            'symbol-placement': 'line', 'text-size': 10, 'text-field': ['number-format', ['get', 'ele'], {}],
            'text-font': ['Noto Sans Regular'],
          },
          paint: { 'text-color': '#8a5a2b', 'text-halo-color': '#fff', 'text-halo-width': 1.2 },
        },
        { id: 'pistes', type: 'raster', source: 'pistes', paint: { 'raster-opacity': 0.95 } },
        {
          id: 'regions', type: 'line', source: 'regions',
          paint: { 'line-color': '#2266dd', 'line-width': 1.5, 'line-dasharray': [3, 2] },
        },
        {
          id: 'tracks-casing', type: 'line', source: 'tracks', layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#fff', 'line-width': 6, 'line-opacity': 0.8 },
        },
        {
          id: 'tracks', type: 'line', source: 'tracks', layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': ['get', 'color'], 'line-width': 3.5 },
        },
        {
          // A few small arrows showing which way the track goes (widely spaced on purpose).
          id: 'track-arrows', type: 'symbol', source: 'tracks', minzoom: 10,
          layout: {
            'symbol-placement': 'line',
            'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 10, 160, 13, 260, 16, 450],
            'icon-image': ['concat', 'arrow-', ['get', 'color']],
            'icon-size': 0.72, // ~16 px
            'icon-rotation-alignment': 'map',
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
            'icon-padding': 0,
          },
        },
        {
          id: 'recording', type: 'line', source: 'recording', layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#ff2d55', 'line-width': 4 },
        },
        {
          id: 'nav', type: 'line', source: 'nav', layout: { 'line-cap': 'round' },
          paint: { 'line-color': '#111', 'line-width': 2.5, 'line-dasharray': [1, 2.5], 'line-opacity': 0.75 },
        },
        {
          id: 'plan-casing', type: 'line', source: 'plan', filter: ['==', ['geometry-type'], 'LineString'],
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#fff', 'line-width': 7 },
        },
        {
          // legs that follow trails: solid
          id: 'plan', type: 'line', source: 'plan', filter: ['!=', ['get', 'source'], 'line'],
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#7b2ff7', 'line-width': 4 },
        },
        {
          // straight legs: dashed
          id: 'plan-straight', type: 'line', source: 'plan', filter: ['==', ['get', 'source'], 'line'],
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#7b2ff7', 'line-width': 3.5, 'line-dasharray': [2, 1.5] },
        },
        {
          id: 'waypoints', type: 'circle', source: 'waypoints',
          paint: {
            'circle-radius': ['case', ['get', 'pin'], 8, 6],
            'circle-color': ['get', 'color'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5,
          },
        },
        {
          id: 'waypoint-labels', type: 'symbol', source: 'waypoints', minzoom: 11,
          layout: { 'text-field': ['get', 'name'], 'text-size': 12, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-font': ['Noto Sans Regular'], 'text-optional': true },
          paint: { 'text-color': '#222', 'text-halo-color': '#fff', 'text-halo-width': 1.5 },
        },
        {
          id: 'cursor', type: 'circle', source: 'cursor',
          paint: { 'circle-radius': 7, 'circle-color': '#111', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 },
        },
      ],
    };

    this.map = new maplibregl.Map({
      container,
      style,
      // first run: fit the whole Alps (Nice to Vienna) on any screen size; afterwards, the last view
      ...(view ? { center: view.center, zoom: view.zoom } : { bounds: [[5.4, 43.6], [16.4, 48.3]] as [[number, number], [number, number]], fitBoundsOptions: { padding: 10 } }),
      maxZoom: 18,
      maxPitch: 75,
      attributionControl: { compact: true },
      // A missing tile while offline is normal: don't spam errors.
      cancelPendingTileRequestsWhileZooming: true,
    });
    // Direction arrows are drawn on demand, one per track colour.
    this.map.on('styleimagemissing', (e) => {
      if (!e.id.startsWith('arrow-') || this.map.hasImage(e.id)) return;
      this.map.addImage(e.id, arrowImage(e.id.slice(6)), { pixelRatio: 2 });
    });
    this.map.on('error', (e) => {
      if ((e as any).sourceId || /tile|Failed to fetch|NetworkError|AJAXError/i.test(String(e.error?.message))) return;
      console.warn(e.error);
    });
    this.map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    this.map.addControl(new maplibregl.ScaleControl({ unit: state.units }), 'bottom-left');
    // Ready as soon as the style is parsed. (Don't wait for 'load': it needs a
    // render frame after every source settles, which may never come when offline.)
    this.ready = new Promise((r) => {
      const check = () => {
        if (this.map.isStyleLoaded() || this.map.getLayer('hillshade')) {
          this.map.off('styledata', check);
          r();
        }
      };
      this.map.on('styledata', check);
      check();
    });
    this.ready.then(() => this.apply());
  }

  basemapDef(): RasterSourceDef | null {
    const id = this.state.basemap;
    if (id === 'custom' && this.customBasemap)
      return { id: 'custom', name: 'Custom', url: this.customBasemap, minzoom: 0, maxzoom: 18, tileSize: 256, attribution: '' };
    if (id.startsWith('file:')) return null;
    return BASEMAPS.find((b) => b.id === id) ?? BASEMAPS[0];
  }

  private setBasemap(): void {
    const m = this.map;
    if (m.getLayer('basemap')) m.removeLayer('basemap');
    if (m.getSource('basemap')) m.removeSource('basemap');
    const id = this.state.basemap;
    if (id.startsWith('file:')) {
      const f = this.files.find((x) => 'file:' + x.id === id);
      if (!f) { this.state.basemap = DEFAULT_LAYERS.basemap; return this.setBasemap(); }
      m.addSource('basemap', { type: 'raster', url: `pmtiles://${f.id}`, tileSize: f.tileSize || 256 });
    } else {
      m.addSource('basemap', rasterSource(this.basemapDef()!));
    }
    m.addLayer({ id: 'basemap', type: 'raster', source: 'basemap' }, 'hillshade');
    this.currentBasemap = id;
  }
  private currentBasemap = '';

  setVisible(layer: string, on: boolean) {
    if (this.map.getLayer(layer)) this.map.setLayoutProperty(layer, 'visibility', on ? 'visible' : 'none');
  }

  apply() {
    const s = this.state;
    const m = this.map;
    if (!m.getLayer('hillshade')) return;
    if (this.currentBasemap !== s.basemap) this.setBasemap();
    // Winter: cool, bright, low-saturation topo + blue-shadow hillshade + ski routes.
    m.setPaintProperty('basemap', 'raster-saturation', s.winter ? -0.75 : 0);
    m.setPaintProperty('basemap', 'raster-brightness-min', s.winter ? 0.12 : 0);
    m.setPaintProperty('basemap', 'raster-contrast', s.winter ? 0.08 : 0);
    m.setPaintProperty('hillshade', 'hillshade-shadow-color', s.winter ? '#24406e' : '#3d3d3d');
    m.setPaintProperty('hillshade', 'hillshade-highlight-color', s.winter ? '#ffffff' : '#ffffff');
    m.setPaintProperty('hillshade', 'hillshade-accent-color', s.winter ? '#6f8fbf' : '#000000');
    m.setPaintProperty('hillshade', 'hillshade-exaggeration', s.winter ? 0.5 : 0.35);
    m.setPaintProperty('background', 'background-color', s.winter ? '#f4f8fc' : '#f2efe9');
    this.setVisible('hillshade', s.hillshade || s.winter);
    this.setVisible('slope', s.slope);
    m.setPaintProperty('slope', 'raster-opacity', s.slopeOpacity);
    this.setVisible('aspect', s.aspect);
    this.setVisible('contour-lines', s.contours);
    this.setVisible('contour-labels', s.contours);
    this.setVisible('pistes', s.pistes || s.winter);
    if (s.terrain3d) {
      m.setTerrain({ source: 'dem', exaggeration: 1.2 });
      if (m.getPitch() < 30) m.easeTo({ pitch: 60 });
    } else {
      m.setTerrain(null);
      if (m.getPitch() > 0) m.easeTo({ pitch: 0 });
    }
  }

  setTracks(tracks: Track[]) {
    const lines: GeoJSON.Feature[] = [];
    const pts: GeoJSON.Feature[] = [];
    for (const t of tracks) {
      if (!t.visible) continue;
      if (t.segments.length)
        lines.push({
          type: 'Feature',
          properties: { id: t.id, color: t.color, name: t.name },
          geometry: { type: 'MultiLineString', coordinates: t.segments.map((s) => s.map((p) => [p[0], p[1]])) },
        });
      t.waypoints.forEach((w, i) =>
        pts.push({
          type: 'Feature',
          properties: { id: t.id, i, color: t.color, name: w.name, desc: w.desc ?? '', ele: w.ele, pin: t.source === 'pins' },
          geometry: { type: 'Point', coordinates: [w.lon, w.lat] },
        }),
      );
    }
    (this.map.getSource('tracks') as GeoJSONSource)?.setData({ type: 'FeatureCollection', features: lines });
    (this.map.getSource('waypoints') as GeoJSONSource)?.setData({ type: 'FeatureCollection', features: pts });
  }

  setGeo(source: 'recording' | 'regions' | 'cursor' | 'plan' | 'nav', data: GeoJSON.FeatureCollection) {
    (this.map.getSource(source) as GeoJSONSource)?.setData(data);
  }
}

function rasterSource(d: RasterSourceDef): maplibregl.RasterSourceSpecification {
  return { type: 'raster', tiles: [d.url], tileSize: d.tileSize, minzoom: d.minzoom, maxzoom: d.maxzoom, attribution: d.attribution };
}

// A small chevron pointing right (the direction of travel along the line),
// in the track colour with a white outline so it reads on any background.
function arrowImage(color: string): ImageData {
  const S = 44; // drawn at 2x: 22 px on screen
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d')!;
  ctx.beginPath();
  ctx.moveTo(9, 7);
  ctx.lineTo(36, 22);
  ctx.lineTo(9, 37);
  ctx.lineTo(16, 22);
  ctx.closePath();
  ctx.lineJoin = 'round';
  ctx.lineWidth = 5;
  ctx.strokeStyle = '#fff';
  ctx.stroke();
  ctx.fillStyle = /^#[0-9a-f]{3,8}$/i.test(color) ? color : '#e6194b';
  ctx.fill();
  return ctx.getImageData(0, 0, S, S);
}

export function emptyFC(): GeoJSON.FeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}
