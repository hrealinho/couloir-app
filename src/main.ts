import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { MapView, DEFAULT_LAYERS, registerMapFile, inspectPmtiles, emptyFC, type LayerState, type MapFile } from './map';
import { BASEMAPS, PISTES, covers, demNativeZoom, DEFAULT_DEM_URL, DEM_MAXZOOM, SLOPE_CLASSES, ASPECT_COLORS, ASPECT_NAMES } from './sources';
import { configureTerrain, sampleTerrain, sampleMany, terrainSupported } from './terrain';
import { getAll, put, del, kv, uid } from './db';
import { importFile, toGpx, trackBounds, computeStats, pickColor, type Track, type Waypoint } from './tracks';
import { Recorder } from './recorder';
import { drawProfile, trackSeries, smoothSlopes, type Series } from './profile';
import { Planner } from './plan';
import { Navigator, cardinal, type NavTarget } from './nav';
import { downloadTrails, deleteTrails } from './trails';
import { planUrls, countTiles, downloadRegion, deleteRegion, storageInfo, clearBrowseCache, type Region, type LayerPlan, type BBox } from './offline';
import { fmtDist, fmtEle, fmtDuration, fmtBytes, fmtCoord, esc } from './format';
import { ICONS } from './icons';
import { $, toast, ask, askText, confirmDialog, shareOrDownload, haptic, debounce, throttle, pick } from './ui';
import { ACTIVITIES, activity, activityFromText, type ActivityId } from './activities';
import { isNative, onBackButton, onIncomingFiles } from './native';
import { checkForUpdate, currentBuild } from './updater';
import { startHeading } from './heading';
import { getForecast } from './weather';
import { weatherHtml, type WxState, type WxPoint } from './weather-ui';

// ---------- state ----------
const defaultUnits: LayerState['units'] = /^en-(US|LR|MM)$/.test(navigator.language) ? 'imperial' : 'metric';
const layers: LayerState = { ...DEFAULT_LAYERS, units: defaultUnits, ...((await kv.get<LayerState>('layers')) ?? {}) };
const demUrl = (await kv.get<string>('demUrl')) || DEFAULT_DEM_URL;
const customBasemap = (await kv.get<string>('customBasemap')) || '';
// A saved base map that no longer exists (e.g. the removed USGS maps) falls back to the default.
if (!BASEMAPS.some((b) => b.id === layers.basemap) && !layers.basemap.startsWith('file:') && !(layers.basemap === 'custom' && customBasemap))
  layers.basemap = DEFAULT_LAYERS.basemap;
const view = await kv.get<{ center: [number, number]; zoom: number }>('view');
let tracks: Track[] = (await getAll<Track>('tracks')).sort((a, b) => b.createdAt - a.createdAt);
let regions: Region[] = await getAll<Region>('regions');
let files: MapFile[] = await getAll<MapFile>('files');
const savedFolders: string[] = (await kv.get<string[]>('folders')) ?? [];
files.forEach(registerMapFile);
await configureTerrain(demUrl);

const mv = new MapView($('#map'), layers, demUrl, customBasemap, view);
mv.files = files;
const map = mv.map;
const units = () => layers.units;

// icons
document.querySelectorAll<HTMLElement>('[data-icon]').forEach((el) => (el.innerHTML = (ICONS as any)[el.dataset.icon!]));
$('#fab-slope').innerHTML = ICONS.slope;
$('#fab-pin').innerHTML = ICONS.pin;
$('#fab-plan').innerHTML = ICONS.route;
for (const id of ['#sheet-close', '#rec-hide', '#pl-close', '#nav-stop']) $(id).innerHTML = ICONS.close;
$('#sheet-back').innerHTML = ICONS.back;
$('#pl-undo').innerHTML = ICONS.undo + 'Undo';

const geolocate = new maplibregl.GeolocateControl({
  positionOptions: { enableHighAccuracy: true },
  trackUserLocation: true,
  showAccuracyCircle: true,
});
map.addControl(geolocate, 'top-right');
startHeading(map); // compass beam on the location dot

const saveLayers = () => kv.set('layers', { ...layers });
const saveView = debounce(() => {
  const c = map.getCenter();
  kv.set('view', { center: [c.lng, c.lat], zoom: map.getZoom() });
}, 800);

function applyLayers() {
  mv.apply();
  saveLayers();
  $('#fab-slope').classList.toggle('on', layers.slope);
  checkCoverage();
}

// Warn (once per base map and area) when the base map has no tiles here,
// e.g. USGS maps outside the USA, instead of silently showing a blank map.
let coverageWarned = '';
function checkCoverage() {
  const def = BASEMAPS.find((b) => b.id === layers.basemap);
  if (!def || !mv.map) return;
  const c = mv.map.getCenter();
  if (covers(def, c.lng, c.lat)) { if (coverageWarned === def.id) coverageWarned = ''; return; }
  if (coverageWarned === def.id) return;
  coverageWarned = def.id;
  toast(`${def.name.replace(/ \(.*\)$/, '')} has no coverage here, so the map is blank.`, {
    action: 'Use OpenTopoMap',
    ms: 10000,
    onAction: () => { layers.basemap = 'opentopo'; applyLayers(); if (openSheet === 'layers') render(); },
  });
}


terrainSupported().then((ok) => {
  if (!ok) toast('This browser can’t draw slope maps. On iPhone, update to iOS 16.4 or later.', { ms: 10000 });
});

// ---------- terrain readout at the crosshair ----------
let readSeq = 0;
const updateReadout = debounce(async () => {
  saveView();
  const c = map.getCenter();
  const seq = ++readSeq;
  const s = await sampleTerrain(c.lng, c.lat, Math.min(map.getZoom() + 1, DEM_MAXZOOM)).catch(() => null);
  if (seq !== readSeq) return;
  // coordinates and terrain values change together, never out of step
  $('#r-coord').textContent = fmtCoord(c.lng, c.lat);
  if (!s) {
    $('#r-ele').textContent = 'No terrain data';
    $('#r-slope').innerHTML = '';
    return;
  }
  $('#r-ele').textContent = fmtEle(s.elevation, units());
  const cls = SLOPE_CLASSES.find((k) => s.slope >= k.min && s.slope < k.max);
  const bg = cls ? `rgb(${cls.color.slice(0, 3).join(',')})` : 'var(--chip)';
  const fg = cls && cls.min >= 40 ? '#fff' : 'var(--ink)';
  $('#r-slope').innerHTML =
    `<span class="slope-chip" style="background:${bg};color:${fg}">${Math.round(s.slope)}°</span>` +
    (s.slope >= 5 ? `<span class="aspect">${ASPECT_NAMES[Math.round(s.aspect / 45) % 8]}</span>` : '');
}, 120);
map.on('move', updateReadout);

// ---------- online/offline badge ----------
const net = () => {
  $('#netstate').hidden = navigator.onLine;
  $('#netstate').innerHTML = ICONS.wifiOff + 'Offline';
};
addEventListener('online', net);
addEventListener('offline', net);
net();

// ---------- sheets ----------
type SheetName = 'layers' | 'offline' | 'tracks' | 'settings' | 'track' | 'weather';
let openSheet: SheetName | null = null;
let openTrackId: string | null = null;
const sheet = $('#sheet');

function showSheet(name: SheetName | null) {
  if (name && planner.active) planner.stop();
  openSheet = name;
  document.querySelectorAll<HTMLElement>('#toolbar [data-sheet]').forEach((b) =>
    b.classList.toggle('active', b.dataset.sheet === name || (name === 'track' && b.dataset.sheet === 'tracks')),
  );
  sheet.classList.toggle('open', !!name);
  if (name !== 'track') sheet.classList.remove('peek');
  if (name !== 'tracks' && name !== 'track') { lib.selecting = false; lib.selected.clear(); }
  sheet.setAttribute('aria-hidden', String(!name));
  document.body.classList.toggle('sheet-open', !!name);
  $('#sheet-back').hidden = !(name === 'track' || (name === 'weather' && !!wx?.trackId));
  mv.setGeo('regions', name === 'offline' ? regionsFC() : emptyFC());
  if (name !== 'track') mv.setGeo('cursor', emptyFC());
  if (name) { $('#sheet-body').scrollTop = 0; render(); }
}

function render() {
  const body = $('#sheet-body');
  const title = $('#sheet-title');
  if (openSheet === 'layers') { title.textContent = 'Map layers'; body.innerHTML = layersHtml(); bindLayers(); }
  else if (openSheet === 'offline') { title.textContent = 'Offline maps'; body.innerHTML = offlineHtml(); bindOffline(); }
  else if (openSheet === 'tracks') {
    title.textContent = lib.folder ?? 'Tracks & waypoints';
    $('#sheet-back').hidden = !lib.folder;
    body.innerHTML = tracksHtml();
    bindTracks();
  }
  else if (openSheet === 'track') { renderTrack(); }
  else if (openSheet === 'settings') { title.textContent = 'Settings'; body.innerHTML = settingsHtml(); bindSettings(); }
  else if (openSheet === 'weather' && wx) { title.textContent = wx.title; body.innerHTML = weatherHtml(wx, units()); bindWeather(); }
}

document.querySelectorAll<HTMLElement>('#toolbar [data-sheet]').forEach((b) =>
  b.addEventListener('click', () => {
    haptic(5);
    const want = b.dataset.sheet as SheetName;
    showSheet(openSheet === want || (openSheet === 'track' && want === 'tracks') ? null : want);
  }),
);
$('#sheet-close').onclick = () => showSheet(null);
$('#sheet-back').onclick = () => {
  if (openSheet === 'weather' && wx?.trackId) openTrack(wx.trackId, false);
  else if (openSheet === 'tracks' && lib.folder) { lib.folder = null; render(); }
  else showSheet('tracks');
};

// Sheet gestures. Swipe down to close. On a track, the first swipe down (or a
// tap on the handle) shrinks the sheet to just the elevation profile so the
// map gets the room; swipe up (or tap again) to bring the details back.
function setPeek(on: boolean) {
  if (openSheet !== 'track' || sheet.classList.contains('peek') === on) return;
  sheet.classList.toggle('peek', on);
  haptic(5);
  const t = tracks.find((x) => x.id === openTrackId);
  // re-fit the track into the map area that's now visible
  if (t) setTimeout(() => fitTrack(t), 340);
}
{
  let y0: number | null = null, dy = 0;
  const head = sheet.querySelectorAll<HTMLElement>('.sheet-grip, .sheet-head');
  head.forEach((h) => {
    h.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      y0 = e.clientY; dy = 0;
      h.setPointerCapture(e.pointerId);
      sheet.style.transition = 'none';
    });
    h.addEventListener('pointermove', (e) => {
      if (y0 == null) return;
      dy = e.clientY - y0;
      sheet.style.transform = `translateY(${Math.max(0, dy)}px)`;
    });
    const end = () => {
      if (y0 == null) return;
      y0 = null;
      sheet.style.transition = '';
      sheet.style.transform = '';
      const peek = sheet.classList.contains('peek');
      if (Math.abs(dy) < 6 && openSheet === 'track') setPeek(!peek); // tap
      else if (dy > 60) { if (openSheet === 'track' && !peek) setPeek(true); else showSheet(null); }
      else if (dy < -40 && peek) setPeek(false);
    };
    h.addEventListener('pointerup', end);
    h.addEventListener('pointercancel', end);
  });
}

// ---------- Weather ----------
let wx: WxState | null = null;
let wxSeq = 0;

async function loadWeather(force = false) {
  if (!wx) return;
  const s = wx, seq = ++wxSeq;
  s.loading = true;
  s.error = undefined;
  if (openSheet === 'weather') render();
  try {
    const [ra, rb] = await Promise.all([
      getForecast(s.a.lon, s.a.lat, s.a.ele, force),
      s.b ? getForecast(s.b.lon, s.b.lat, s.b.ele, force) : Promise.resolve(undefined),
    ]);
    if (seq !== wxSeq || wx !== s) return;
    s.ra = ra;
    s.rb = rb;
    s.day = Math.min(s.day, ra.forecast.daily.date.length - 1);
  } catch (e: any) {
    if (seq !== wxSeq || wx !== s) return;
    s.error = e?.message || String(e);
  }
  s.loading = false;
  if (openSheet === 'weather') render();
}

function openWeatherPoint(p: WxPoint, title: string) {
  wx = { mode: 'point', title, a: p, day: 0, loading: true };
  showSheet('weather');
  loadWeather();
}

function openWeatherTrack(t: Track) {
  const pts = t.segments.flat();
  if (!pts.length) return;
  const withEle = pts.filter((p) => p[2] != null);
  const top = withEle.length ? withEle.reduce((m, p) => (p[2]! > m[2]! ? p : m)) : pts[Math.floor(pts.length / 2)];
  const first = pts[0];
  wx = {
    mode: 'track', title: `Weather · ${t.name}`, trackId: t.id, day: 0, loading: true,
    a: { lon: first[0], lat: first[1], ele: first[2], label: 'Start' },
    b: { lon: top[0], lat: top[1], ele: top[2], label: 'High point' },
    routeMin: t.stats.minEle, routeMax: t.stats.maxEle,
  };
  showSheet('weather');
  loadWeather();
}

function bindWeather() {
  const body = $('#sheet-body');
  body.querySelectorAll<HTMLElement>('[data-day]').forEach((b) => (b.onclick = () => {
    if (!wx) return;
    wx.day = +b.dataset.day!;
    const strip = body.querySelector('.wx-days');
    const x = strip ? strip.scrollLeft : 0;
    render();
    const ns = $('#sheet-body').querySelector('.wx-days');
    if (ns) ns.scrollLeft = x;
  }));
  const r = document.getElementById('wx-refresh');
  if (r) r.onclick = () => loadWeather(true);
}

// Tap the readout box: weather for the spot under the crosshair, at its elevation.
$('#readout').onclick = async () => {
  haptic(5);
  const c = map.getCenter();
  const s = await sampleTerrain(c.lng, c.lat, 14).catch(() => null);
  openWeatherPoint({ lon: c.lng, lat: c.lat, ele: s ? Math.round(s.elevation) : null, label: 'Here' }, 'Weather here');
};

// ---------- Layers ----------
function sw(key: keyof LayerState, label: string, sub = '', extra = '') {
  return `<label class="row toggle"><div class="grow"><div class="title">${label}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>
    <input type="checkbox" class="switch" data-key="${key}" ${layers[key] ? 'checked' : ''}></label>${extra}`;
}

const THUMBS: Record<string, string> = {
  opentopo: 'linear-gradient(135deg,#dfe8c9 0 30%,#c9dcae 30% 45%,#f3efe2 45% 70%,#cfe0f0 70%)',
  custom: 'repeating-linear-gradient(45deg,#e8edf2 0 8px,#d6dee6 8px 16px)',
  file: 'linear-gradient(135deg,#d9e4ef,#b8c9da)',
};

function layersHtml() {
  const bases = [
    ...BASEMAPS.map((b) => {
      const here = covers(b, map.getCenter().lng, map.getCenter().lat);
      return { id: b.id, name: b.name.replace(/ \(.*\)$/, ''), sub: here ? (b.name.match(/\((.*)\)/) || [])[1] || '' : 'No coverage here', thumb: THUMBS[b.id], out: !here };
    }),
    ...(customBasemap ? [{ id: 'custom', name: 'Custom', sub: 'Your tile URL', thumb: THUMBS.custom }] : []),
    ...files.map((f) => ({ id: 'file:' + f.id, name: f.name, sub: 'On device', thumb: THUMBS.file })),
  ];
  const slopeLegend = `<div class="legend">${SLOPE_CLASSES.map(
    (k) => `<span style="background:rgb(${k.color.slice(0, 3).join(',')});${k.min >= 40 ? 'color:#fff' : ''}">${k.min}${k.max > 90 ? '+' : '–' + k.max}°</span>`,
  ).join('')}</div>`;
  const aspectLegend = `<div class="legend">${ASPECT_COLORS.map(
    (c, i) => `<span style="background:rgb(${c.join(',')});color:#fff">${ASPECT_NAMES[i]}</span>`,
  ).join('')}</div>`;
  return `
  <div class="group"><h3>Base map</h3>
    <div class="cards">
      ${bases.map((b) => `<label class="card ${layers.basemap === b.id ? 'sel' : ''} ${(b as any).out ? 'out' : ''}"><input type="radio" name="basemap" value="${esc(b.id)}" ${layers.basemap === b.id ? 'checked' : ''}>
        <span class="thumb" style="background:${b.thumb}"></span><span class="card-name">${esc(b.name)}</span><span class="card-sub">${esc(b.sub)}</span></label>`).join('')}
      <button class="card add" id="add-map-file"><span class="thumb">${ICONS.plus}</span><span class="card-name">Map file</span><span class="card-sub">.pmtiles</span></button>
    </div>
  </div>
  <div class="group"><h3>Avalanche terrain</h3>
    ${sw('slope', 'Slope angle', 'Shaded from 27°', slopeLegend +
      `<div class="slider-row"><span>Opacity</span><input type="range" min="0.2" max="1" step="0.05" value="${layers.slopeOpacity}" id="slope-op"></div>`)}
    ${sw('aspect', 'Slope aspect', 'Which way slopes over 20° face', layers.aspect ? aspectLegend : '')}
  </div>
  <div class="group"><h3>Winter</h3>
    ${sw('winter', 'Winter map', 'Snow-toned topo, blue shading, ski routes')}
    ${layers.winter ? '' : sw('pistes', 'Ski routes overlay', 'Ski touring, nordic and pistes (OpenSnowMap)')}
  </div>
  <div class="group"><h3>Terrain</h3>
    ${sw('hillshade', 'Hillshade')}
    ${sw('contours', 'Contour lines', layers.units === 'imperial' ? '40 ft interval up close' : '10–20 m interval up close')}
    ${sw('terrain3d', '3D terrain', 'Tilt with two fingers')}
  </div>`;
}

function bindLayers() {
  document.querySelectorAll<HTMLInputElement>('#sheet-body input[data-key]').forEach((el) =>
    el.addEventListener('change', () => {
      (layers as any)[el.dataset.key!] = el.checked;
      applyLayers();
      if (el.dataset.key === 'aspect' || el.dataset.key === 'winter') render();
    }),
  );
  document.querySelectorAll<HTMLInputElement>('#sheet-body input[name=basemap]').forEach((el) =>
    el.addEventListener('change', () => {
      layers.basemap = el.value;
      applyLayers();
      render();
    }),
  );
  $<HTMLInputElement>('#slope-op').oninput = (e) => {
    layers.slopeOpacity = +(e.target as HTMLInputElement).value;
    applyLayers();
  };
  $('#add-map-file').onclick = () => $('#file-map').click();
}

$('#fab-slope').onclick = () => {
  haptic();
  layers.slope = !layers.slope;
  applyLayers();
  toast(layers.slope ? 'Slope angle on' : 'Slope angle off', { ms: 1200 });
  if (openSheet === 'layers') render();
};

$<HTMLInputElement>('#file-map').onchange = async (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (!file.name.toLowerCase().endsWith('.pmtiles')) return toast('Choose a .pmtiles file');
  try {
    const info = await inspectPmtiles(file);
    const f: MapFile = {
      id: uid(), name: file.name.replace(/\.pmtiles$/i, ''), blob: file, ...info, tileSize: 256,
      createdAt: Date.now(), size: file.size,
    };
    toast('Saving map file to device…');
    await put('files', f);
    files.push(f);
    registerMapFile(f);
    layers.basemap = 'file:' + f.id;
    applyLayers();
    map.fitBounds(info.bounds as any, { padding: 20 });
    toast(`Added ${f.name} (${fmtBytes(f.size)})`);
    render();
  } catch (err: any) {
    toast(err.message || String(err), { ms: 6000 });
  }
};

// ---------- Offline ----------
let dl: { region: Region; abort: AbortController } | null = null;
let offMaxZoom = 15;
const offLayers = { base: true, dem: true, pistes: layers.winter || layers.pistes, trails: true };
let storage = { usage: 0, quota: 0, persisted: false };

function viewBBox(): BBox {
  const b = map.getBounds();
  return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
}

// What a download of the current view would contain. Tiles are only counted
// here (listing them for a zoomed-out view would freeze the app).
function terrainZoom() {
  const c = map.getCenter();
  return Math.min(offMaxZoom, DEM_MAXZOOM, demNativeZoom(c.lng, c.lat));
}
function currentPlan(): { plan: LayerPlan[]; est: number; count: number } {
  const plan: LayerPlan[] = [];
  const base = baseHere();
  if (offLayers.base && base) plan.push({ name: base.name.replace(/ \(.*\)$/, ''), template: base.url, minzoom: 0, maxzoom: Math.min(offMaxZoom, base.maxzoom), buffer: 0 });
  if (offLayers.dem) plan.push({ name: 'Terrain', template: demUrl, minzoom: 0, maxzoom: terrainZoom(), buffer: 1 });
  if (offLayers.pistes) plan.push({ name: 'Ski routes', template: PISTES.url, minzoom: 0, maxzoom: Math.min(offMaxZoom, PISTES.maxzoom), buffer: 0 });
  const bb = viewBBox();
  let count = 0, est = 0;
  for (const l of plan) {
    const n = countTiles(bb, [l]);
    count += n;
    est += n * (l.name === 'Terrain' ? 75e3 : l.name === 'Ski routes' ? 4e3 : 22e3);
  }
  return { plan, est, count };
}

// The current base map, or null if it's a device file or has no tiles here.
function baseHere() {
  const b = mv.basemapDef();
  const c = map.getCenter();
  return b && covers(b, c.lng, c.lat) ? b : null;
}

function regionsFC(): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: regions.map((r) => {
      const [w, s, e, n] = r.bbox;
      return { type: 'Feature', properties: { name: r.name }, geometry: { type: 'LineString', coordinates: [[w, s], [e, s], [e, n], [w, n], [w, s]] } };
    }),
  };
}

function areaKm2(b: BBox) {
  const w = (b[2] - b[0]) * 111.32 * Math.cos((((b[1] + b[3]) / 2) * Math.PI) / 180);
  return w * (b[3] - b[1]) * 110.57;
}

const MAX_TILES = 40000;
function offlineHtml() {
  const base = baseHere();
  const def = mv.basemapDef();
  const { count, est } = currentPlan();
  const tooMany = count > MAX_TILES;
  const baseNote = BASEMAPS.find((b) => b.id === layers.basemap)?.note;
  const a = areaKm2(viewBBox());
  const area = layers.units === 'imperial' ? `${(a / 2.59).toFixed(a > 259 ? 0 : 1)} sq mi` : `${a.toFixed(a > 100 ? 0 : 1)} km²`;
  const pct = dl ? Math.round((100 * dl.region.done) / Math.max(1, dl.region.urls.length)) : 0;
  return `
  ${dl ? `
  <div class="group card-box">
    <div class="title">Downloading “${esc(dl.region.name)}”</div>
    <div class="progress"><div id="dl-bar" style="width:${pct}%"></div></div>
    <div class="sub" id="dl-text"></div>
    <div class="btns"><button class="btn danger" id="dl-cancel">Stop</button></div>
  </div>` : `
  <div class="group">
    <h3>Download the area on screen</h3>
    <div class="note">Move and zoom the map so your trip fills the screen (outlined areas are already saved).</div>
    <div class="field"><span>Name</span><input id="off-name" value="${esc(defaultRegionName())}"></div>
    <div class="field"><span>Detail</span>
      <div class="seg" id="off-zoom">${[12, 13, 14, 15, 16].map((z) => `<button data-z="${z}" class="${z === offMaxZoom ? 'on' : ''}">${{ 12: 'Low', 13: 'Med', 14: 'High', 15: 'Max', 16: 'Ultra' }[z]}</button>`).join('')}</div>
    </div>
    <label class="row toggle"><div class="grow"><div class="title">Base map</div><div class="sub">${base ? esc(base.name) : def ? `${esc(def.name.replace(/ \(.*\)$/, ''))} has no coverage here` : 'Already a file on the device'}</div></div>
      <input type="checkbox" class="switch" id="off-base" ${offLayers.base && base ? 'checked' : ''} ${base ? '' : 'disabled'}></label>
    <label class="row toggle"><div class="grow"><div class="title">Terrain</div><div class="sub">For slope, contours, hillshade, 3D, elevation · saved at full source resolution (zoom ${terrainZoom()})</div></div>
      <input type="checkbox" class="switch" id="off-dem" ${offLayers.dem ? 'checked' : ''}></label>
    <label class="row toggle"><div class="grow"><div class="title">Ski routes</div><div class="sub">OpenSnowMap winter overlay</div></div>
      <input type="checkbox" class="switch" id="off-pistes" ${offLayers.pistes ? 'checked' : ''}></label>
    <label class="row toggle"><div class="grow"><div class="title">Trails</div><div class="sub">OpenStreetMap paths, for route planning with no signal</div></div>
      <input type="checkbox" class="switch" id="off-trails" ${offLayers.trails ? 'checked' : ''}></label>
    <div class="estimate"><b>${area}</b> · ${count.toLocaleString()} tiles · ≈ ${fmtBytes(est)}</div>
    ${tooMany ? `<div class="warn">Too big for one download (max ${MAX_TILES.toLocaleString()} tiles). Zoom in, choose less detail, or download it in parts.</div>` : ''}
    ${baseNote && offLayers.base ? `<div class="note">${esc(baseNote)}</div>` : ''}
    <button class="btn primary wide" id="off-go" ${tooMany || !count ? 'disabled' : ''}>${ICONS.download} Download</button>
  </div>`}
  <div class="group"><h3>Saved areas</h3>
    ${regions.length ? regions.map((r) => `
      <div class="row">
        <div class="grow"><div class="title">${esc(r.name)}</div>
          <div class="sub">${[...r.layers, ...(r.trails ? ['Trails'] : [])].join(' · ')} · ${new Date(r.createdAt).toLocaleDateString()}${r.wantTrails && !r.trails ? ' · <span class="incomplete">trails missing</span>' : ''}${r.complete ? '' : ` · <span class="incomplete">${r.done.toLocaleString()}/${r.urls.length.toLocaleString()} tiles</span>`}</div></div>
        <button class="icon-btn" data-show="${r.id}" aria-label="Show">${ICONS.zoom}</button>
        ${(r.complete && !(r.wantTrails && !r.trails)) || dl ? '' : `<button class="btn small" data-resume="${r.id}">Resume</button>`}
        <button class="icon-btn danger" data-del="${r.id}" aria-label="Delete">${ICONS.trash}</button>
      </div>`).join('') : '<div class="empty">No offline areas yet.</div>'}
  </div>
  ${files.length ? `<div class="group"><h3>Map files</h3>${files.map((f) => `<div class="row"><div class="grow"><div class="title">${esc(f.name)}</div><div class="sub">${fmtBytes(f.size)} · zoom ${f.minzoom}–${f.maxzoom}</div></div><button class="icon-btn danger" data-delfile="${f.id}" aria-label="Delete">${ICONS.trash}</button></div>`).join('')}</div>` : ''}
  <div class="group"><h3>Storage</h3>
    <div class="meter"><div style="width:${storage.quota ? Math.max(1, (100 * storage.usage) / storage.quota) : 0}%"></div></div>
    <div class="sub">${fmtBytes(storage.usage)} used${storage.quota ? ` of ${fmtBytes(storage.quota)}` : ''} · ${storage.persisted ? 'protected from automatic clean-up' : '<b>not protected</b>: on iPhone, add Couloir to your Home Screen'}</div>
  </div>`;
}

function defaultRegionName() {
  const c = map.getCenter();
  return `Area near ${c.lat.toFixed(2)}, ${c.lng.toFixed(2)}`;
}

function bindOffline() {
  storageInfo().then((s) => {
    if (isNative) s.persisted = true; // app storage is private to the app and never auto-cleared
    const changed = s.usage !== storage.usage || s.persisted !== storage.persisted;
    storage = s;
    if (changed && openSheet === 'offline' && !dl) render();
  });
  const q = (id: string) => document.getElementById(id) as HTMLInputElement | null;
  document.querySelectorAll<HTMLElement>('#off-zoom button').forEach((b) => (b.onclick = () => { offMaxZoom = +b.dataset.z!; render(); }));
  q('off-base')?.addEventListener('change', (e) => { offLayers.base = (e.target as HTMLInputElement).checked; render(); });
  q('off-dem')?.addEventListener('change', (e) => { offLayers.dem = (e.target as HTMLInputElement).checked; render(); });
  q('off-pistes')?.addEventListener('change', (e) => { offLayers.pistes = (e.target as HTMLInputElement).checked; render(); });
  q('off-trails')?.addEventListener('change', (e) => { offLayers.trails = (e.target as HTMLInputElement).checked; });
  q('off-go')?.addEventListener('click', () => {
    const { plan, count } = currentPlan();
    if (!count || count > MAX_TILES) return;
    const urls = planUrls(viewBBox(), plan);
    const region: Region = {
      id: uid(), name: q('off-name')!.value.trim() || defaultRegionName(), bbox: viewBBox(), maxzoom: offMaxZoom,
      layers: plan.map((p) => p.name), urls, done: 0, failed: 0, bytes: 0, createdAt: Date.now(), complete: false,
      wantTrails: offLayers.trails,
    };
    regions.push(region);
    startDownload(region);
  });
  q('dl-cancel')?.addEventListener('click', () => dl?.abort.abort());
  updateDlProgress();
  const body = $('#sheet-body');
  body.querySelectorAll<HTMLElement>('[data-show]').forEach((b) => (b.onclick = () => {
    const r = regions.find((x) => x.id === b.dataset.show)!;
    map.fitBounds([[r.bbox[0], r.bbox[1]], [r.bbox[2], r.bbox[3]]], { padding: 10 });
  }));
  body.querySelectorAll<HTMLElement>('[data-resume]').forEach((b) => (b.onclick = () => startDownload(regions.find((x) => x.id === b.dataset.resume)!)));
  body.querySelectorAll<HTMLElement>('[data-del]').forEach((b) => (b.onclick = async () => {
    const r = regions.find((x) => x.id === b.dataset.del)!;
    if (!(await confirmDialog(`Delete “${r.name}”?`, 'Its map tiles will be removed from this device.'))) return;
    await deleteRegion(r, regions);
    await deleteTrails(r.id).catch(() => {});
    regions = regions.filter((x) => x !== r);
    mv.setGeo('regions', regionsFC());
    render();
  }));
  body.querySelectorAll<HTMLElement>('[data-delfile]').forEach((b) => (b.onclick = async () => {
    const f = files.find((x) => x.id === b.dataset.delfile)!;
    if (!(await confirmDialog(`Delete map file “${f.name}”?`))) return;
    await del('files', f.id);
    files = files.filter((x) => x !== f);
    mv.files = files;
    if (layers.basemap === 'file:' + f.id) { layers.basemap = DEFAULT_LAYERS.basemap; applyLayers(); }
    render();
  }));
}

function updateDlProgress() {
  const badge = document.querySelector<HTMLElement>('#toolbar [data-sheet=offline]');
  if (!dl) { badge?.removeAttribute('data-badge'); return; }
  const r = dl.region;
  const pct = Math.floor((100 * r.done) / Math.max(1, r.urls.length));
  badge?.setAttribute('data-badge', pct + '%');
  const bar = document.getElementById('dl-bar');
  const txt = document.getElementById('dl-text');
  if (bar) bar.style.width = `${pct}%`;
  if (txt) txt.textContent = `${r.done.toLocaleString()} of ${r.urls.length.toLocaleString()} tiles · ${fmtBytes(r.bytes)}${r.failed ? ` · ${r.failed} failed` : ''}`;
}

async function startDownload(region: Region) {
  if (!navigator.onLine) return toast('You’re offline. Downloads need a connection.');
  navigator.storage?.persist?.();
  dl = { region, abort: new AbortController() };
  mv.setGeo('regions', regionsFC());
  render();
  await downloadRegion(region, throttle(updateDlProgress, 250), dl.abort.signal);
  // Trail network for offline route planning (one request for the whole area).
  let trailsErr = '';
  if (region.wantTrails && !region.trails && !dl.abort.signal.aborted) {
    const txt = document.getElementById('dl-text');
    if (txt) txt.textContent = 'Saving trails for offline route planning…';
    try {
      const t = await downloadTrails(region.id, region.bbox, dl.abort.signal);
      region.trails = { ways: t.ways.length, nodes: t.ways.reduce((n, w) => n + w.n.length, 0) };
    } catch (e: any) {
      trailsErr = e?.message || String(e);
    }
    await put('regions', region);
  }
  const stopped = dl.abort.signal.aborted;
  dl = null;
  updateDlProgress();
  haptic(30);
  toast(
    region.complete && trailsErr ? `Map saved, but trails couldn’t be downloaded (${trailsErr}). Tap Resume to retry.`
      : region.complete ? `“${region.name}” is ready offline`
      : stopped ? 'Download paused. Tap Resume to continue.'
      : region.unreachable?.length ? `Couldn’t reach ${region.unreachable.join(', ')}. Other layers saved; tap Resume to retry.`
      : `Download incomplete: ${region.failed.toLocaleString()} tiles failed. Tap Resume to retry.`,
    { ms: 6000 },
  );
  if (openSheet === 'offline') render();
}

// ---------- Tracks ----------
const PINS_ID = 'pins';
function pinsTrack(): Track {
  let t = tracks.find((x) => x.id === PINS_ID);
  if (!t) {
    t = {
      id: PINS_ID, name: 'My waypoints', source: 'pins', segments: [], waypoints: [], color: '#ff3b30',
      visible: true, createdAt: Date.now(), stats: computeStats([]),
    };
    tracks.unshift(t);
  }
  return t;
}

function statLine(t: Track) {
  if (t.source === 'pins') return `${t.waypoints.length} waypoint${t.waypoints.length === 1 ? '' : 's'}`;
  const s = t.stats;
  const bits = [];
  if (s.distance) bits.push(fmtDist(s.distance, units()));
  if (s.gain) bits.push('↑ ' + fmtEle(s.gain, units()));
  if (s.duration) {
    const odd = s.duration > 20 * 3600e3 && !!s.movingTime && s.movingTime < s.duration / 2;
    bits.push(fmtDuration(odd ? s.movingTime : s.duration));
  }
  if (t.waypoints.length) bits.push(`${t.waypoints.length} wpt`);
  return bits.join(' · ');
}

const SOURCE_LABEL: Record<Track['source'], string> = { gpx: 'GPX', fit: 'FIT', recorded: 'Recorded', planned: 'Planned', pins: 'Pins' };

// ---------- Track library: folders, activity filter, search, multi-select ----------
const lib = {
  folder: null as string | null, // folder being viewed (null = top level)
  activity: null as ActivityId | 'none' | null, // filter
  query: '',
  selecting: false,
  selected: new Set<string>(),
};
let folderNames = savedFolders; // kept so empty folders survive

function allFolders(): string[] {
  const s = new Set(folderNames);
  tracks.forEach((t) => t.folder && s.add(t.folder));
  return [...s].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}
async function saveFolders(extra?: string, removed?: string) {
  const s = new Set(allFolders());
  if (extra) s.add(extra);
  if (removed) s.delete(removed);
  folderNames = [...s];
  await kv.set('folders', folderNames);
}
const userTracks = () => tracks.filter((t) => t.id !== PINS_ID);
function matches(t: Track) {
  if (lib.activity === 'none' ? !!t.activity : lib.activity != null && t.activity !== lib.activity) return false;
  const q = lib.query.trim().toLowerCase();
  if (q && !t.name.toLowerCase().includes(q) && !(t.folder ?? '').toLowerCase().includes(q) && !(t.notes ?? '').toLowerCase().includes(q)) return false;
  return true;
}
const byNewest = (a: Track, b: Track) => b.createdAt - a.createdAt;

function trackRow(t: Track, showFolder = false) {
  const act = activity(t.activity);
  const sel = lib.selected.has(t.id);
  return `
    <div class="row track-row ${lib.selecting && sel ? 'sel' : ''}" ${lib.selecting && t.id !== PINS_ID ? `data-pickrow="${t.id}"` : ''}>
      ${lib.selecting && t.id !== PINS_ID
        ? `<span class="check ${sel ? 'on' : ''}">${sel ? '✓' : ''}</span>`
        : `<span class="swatch" style="background:${t.color}"></span>`}
      <div class="grow" ${lib.selecting ? '' : `data-open="${t.id}"`}>
        <div class="title">${act ? `<span class="act">${act.icon}</span>` : ''}${esc(t.name)}</div>
        <div class="sub"><span class="tag">${SOURCE_LABEL[t.source]}</span>${statLine(t)}${showFolder && t.folder ? ` · ${esc(t.folder)}` : ''}${t.notes ? ' · 📝' : ''}</div>
      </div>
      ${lib.selecting ? '' : `<input type="checkbox" class="switch" data-vis="${t.id}" ${t.visible ? 'checked' : ''} aria-label="Show on map">`}
    </div>`;
}

function tracksHtml() {
  const pool = userTracks();
  const searching = lib.query.trim() !== '';
  const inFolder = lib.folder;
  // chips: activities present in this view
  const chipPool = inFolder ? pool.filter((t) => t.folder === inFolder) : pool;
  const present = ACTIVITIES.filter((a) => chipPool.some((t) => t.activity === a.id));
  const untagged = chipPool.filter((t) => !t.activity).length;
  const chip = (val: string, label: string, n: number) =>
    `<button class="fchip ${String(lib.activity) === val || (val === 'all' && lib.activity == null) ? 'on' : ''}" data-act="${val}">${label}${n >= 0 ? ` <small>${n}</small>` : ''}</button>`;
  const chips = present.length
    ? `<div class="chips-row">${chip('all', 'All', chipPool.length)}${present.map((a) => chip(a.id, `${a.icon} ${a.label}`, chipPool.filter((t) => t.activity === a.id).length)).join('')}${untagged ? chip('none', 'No activity', untagged) : ''}</div>`
    : '';

  const scope = searching ? pool : pool.filter((t) => (t.folder ?? null) === inFolder);
  const list = scope.filter(matches).sort(byNewest);
  const folders = !searching && !inFolder
    ? allFolders().map((name) => {
        const ts = pool.filter((t) => t.folder === name);
        return { name, ts, shown: ts.filter(matches) };
      }).filter((f) => lib.activity == null || f.shown.length)
    : [];
  const pins = !inFolder && !searching ? tracks.find((t) => t.id === PINS_ID) : undefined;
  const scopeTracks = inFolder ? pool.filter((t) => t.folder === inFolder) : pool;

  const selBar = lib.selecting ? `
    <div class="selbar">
      <div class="selbar-top"><b>${lib.selected.size} selected</b>
        <button class="btn small" data-bulk="all">${list.length && list.every((t) => lib.selected.has(t.id)) ? 'Select none' : 'Select all'}</button>
        <button class="btn small primary" data-bulk="done">Done</button></div>
      <div class="tactions">
        <button data-bulk="move" ${lib.selected.size ? '' : 'disabled'}>${ICONS.folder}<span>Folder</span></button>
        <button data-bulk="activity" ${lib.selected.size ? '' : 'disabled'}><i class="emoji">🏷️</i><span>Activity</span></button>
        <button data-bulk="show" ${lib.selected.size ? '' : 'disabled'}>${ICONS.eye}<span>Show</span></button>
        <button data-bulk="hide" ${lib.selected.size ? '' : 'disabled'}>${ICONS.eyeOff}<span>Hide</span></button>
        <button data-bulk="delete" class="danger" ${lib.selected.size ? '' : 'disabled'}>${ICONS.trash}<span>Delete</span></button>
      </div>
    </div>` : '';

  const empty = !pool.length && !pins
    ? `<div class="empty big">${ICONS.tracks}<div>No tracks yet</div><p>Import GPX or FIT files from your watch, phone or other apps. Originals are kept on this device. You can also record a track, plan a route, or drop waypoints from the map.</p></div>`
    : !list.length && !folders.length && !pins
      ? `<div class="empty">${searching || lib.activity ? 'Nothing matches.' : inFolder ? 'This folder is empty. Import files here, or move tracks in with Select.' : ''}</div>`
      : '';

  return `
  <div class="lib-top">
    <input type="search" id="lib-q" placeholder="Search tracks" value="${esc(lib.query)}" autocomplete="off" enterkeyhint="search">
    <button class="icon-btn ${lib.selecting ? 'on' : ''}" id="lib-select" aria-label="Select tracks" title="Select">${ICONS.select}</button>
  </div>
  ${chips}
  ${selBar}
  ${lib.selecting ? '' : `<div class="btns">
    <button class="btn primary" id="tr-import">${ICONS.file} Import${inFolder ? ' here' : ''}</button>
    ${!inFolder ? `<button class="btn" id="tr-newfolder">${ICONS.folder} New folder</button>` : `<button class="btn" id="tr-folder-more">${ICONS.more} Folder</button>`}
    ${scopeTracks.length ? `<button class="btn" id="tr-all">${scopeTracks.some((t) => t.visible) ? 'Hide all' : 'Show all'}</button>` : ''}
  </div>`}
  ${pins && !lib.selecting && (lib.activity == null) ? `<div class="group">${trackRow(pins)}</div>` : ''}
  ${folders.length ? `<div class="group">${folders.map((f) => `
    <div class="row folder-row">
      <span class="folder-ic">${ICONS.folder}</span>
      <div class="grow" data-openfolder="${esc(f.name)}"><div class="title">${esc(f.name)}</div>
        <div class="sub">${f.shown.length}${lib.activity != null ? ` of ${f.ts.length}` : ''} track${f.ts.length === 1 ? '' : 's'}${f.ts.length ? ' · ' + fmtDist(f.ts.reduce((n, t) => n + t.stats.distance, 0), units()) : ''}</div></div>
      ${lib.selecting ? '' : `<input type="checkbox" class="switch" data-fvis="${esc(f.name)}" ${f.ts.some((t) => t.visible) ? 'checked' : ''} aria-label="Show folder on map" ${f.ts.length ? '' : 'disabled'}>`}
      <span class="chev">${ICONS.chevron}</span>
    </div>`).join('')}</div>` : ''}
  ${list.length ? `<div class="group">${!inFolder && !searching && folders.length ? '<h3>Not in a folder</h3>' : ''}${list.map((t) => trackRow(t, searching)).join('')}</div>` : ''}
  ${empty}`;
}

// Choose a folder: returns the folder name, null for "no folder", or undefined if cancelled.
async function chooseFolder(current?: string): Promise<string | null | undefined> {
  const v = await pick<string>('Move to folder', [
    ...allFolders().map((f) => ({ value: f, label: f, icon: ICONS.folder, selected: f === current, sub: `${userTracks().filter((t) => t.folder === f).length} tracks` })),
    { value: '__new__', label: 'New folder…', icon: ICONS.plus },
    { value: '__none__', label: 'No folder', icon: '–', selected: current == null },
  ]);
  if (v == null) return undefined;
  if (v === '__none__') return null;
  if (v === '__new__') {
    const name = (await ask('New folder', '', 'Create'))?.trim();
    if (!name) return undefined;
    await saveFolders(name);
    return name;
  }
  return v;
}

// Choose an activity: an id, null for "none", or undefined if cancelled.
async function chooseActivity(current?: ActivityId): Promise<ActivityId | null | undefined> {
  const v = await pick<string>('Activity', [
    ...ACTIVITIES.map((a) => ({ value: a.id, label: a.label, icon: a.icon, selected: a.id === current })),
    { value: '__none__', label: 'None', icon: '–', selected: !current },
  ], true);
  if (v == null) return undefined;
  return v === '__none__' ? null : (v as ActivityId);
}

async function saveTracks(ts: Track[]) {
  for (const t of ts) await put('tracks', t);
  mv.setTracks(tracks);
}

function bindTracks() {
  const body = $('#sheet-body');
  const q = $<HTMLInputElement>('#lib-q');
  q.oninput = debounce(() => {
    lib.query = q.value;
    render();
    const nq = document.getElementById('lib-q') as HTMLInputElement | null;
    if (nq) { nq.focus(); nq.setSelectionRange(nq.value.length, nq.value.length); }
  }, 150);
  $('#lib-select').onclick = () => { lib.selecting = !lib.selecting; lib.selected.clear(); render(); };
  body.querySelectorAll<HTMLElement>('[data-act]').forEach((b) => (b.onclick = () => {
    const v = b.dataset.act!;
    lib.activity = v === 'all' ? null : (v as ActivityId | 'none');
    render();
  }));
  const imp = document.getElementById('tr-import');
  if (imp) imp.onclick = () => $('#file-tracks').click();
  const nf = document.getElementById('tr-newfolder');
  if (nf) nf.onclick = async () => {
    const name = (await ask('New folder', '', 'Create'))?.trim();
    if (!name) return;
    await saveFolders(name);
    lib.folder = name;
    render();
  };
  const fm = document.getElementById('tr-folder-more');
  if (fm) fm.onclick = async () => {
    const name = lib.folder!;
    const v = await pick<string>(name, [
      { value: 'rename', label: 'Rename folder', icon: ICONS.edit },
      { value: 'delete', label: 'Delete folder', icon: ICONS.trash, sub: 'Tracks are kept and moved out of it' },
    ]);
    const inside = userTracks().filter((t) => t.folder === name);
    if (v === 'rename') {
      const nn = (await ask('Rename folder', name))?.trim();
      if (!nn || nn === name) return;
      inside.forEach((t) => (t.folder = nn));
      await saveTracks(inside);
      await saveFolders(nn, name);
      lib.folder = nn;
      render();
    } else if (v === 'delete') {
      if (!(await confirmDialog(`Delete folder “${name}”?`, inside.length ? `Its ${inside.length} track${inside.length === 1 ? '' : 's'} will be kept, outside any folder.` : '', 'Delete folder'))) return;
      inside.forEach((t) => delete t.folder);
      await saveTracks(inside);
      await saveFolders(undefined, name);
      lib.folder = null;
      render();
    }
  };
  const all = document.getElementById('tr-all');
  if (all) all.onclick = async () => {
    const scope = lib.folder ? userTracks().filter((t) => t.folder === lib.folder) : tracks;
    const show = !scope.some((t) => t.visible);
    scope.forEach((t) => (t.visible = show));
    await saveTracks(scope);
    render();
  };
  body.querySelectorAll<HTMLInputElement>('[data-vis]').forEach((el) => (el.onchange = async () => {
    const t = tracks.find((x) => x.id === el.dataset.vis)!;
    t.visible = el.checked;
    await saveTracks([t]);
  }));
  body.querySelectorAll<HTMLInputElement>('[data-fvis]').forEach((el) => (el.onchange = async () => {
    const inside = userTracks().filter((t) => t.folder === el.dataset.fvis);
    inside.forEach((t) => (t.visible = el.checked));
    await saveTracks(inside);
  }));
  body.querySelectorAll<HTMLElement>('[data-openfolder]').forEach((el) => (el.onclick = () => {
    lib.folder = el.dataset.openfolder!;
    $('#sheet-body').scrollTop = 0;
    render();
  }));
  body.querySelectorAll<HTMLElement>('[data-open]').forEach((el) => (el.onclick = () => openTrack(el.dataset.open!)));
  body.querySelectorAll<HTMLElement>('[data-pickrow]').forEach((el) => (el.onclick = () => {
    const id = el.dataset.pickrow!;
    if (lib.selected.has(id)) lib.selected.delete(id); else lib.selected.add(id);
    haptic(5);
    render();
  }));
  body.querySelectorAll<HTMLElement>('[data-bulk]').forEach((b) => (b.onclick = async () => {
    const sel = userTracks().filter((t) => lib.selected.has(t.id));
    const op = b.dataset.bulk;
    if (op === 'done') { lib.selecting = false; lib.selected.clear(); }
    else if (op === 'all') {
      const visible = [...body.querySelectorAll<HTMLElement>('[data-pickrow]')].map((e) => e.dataset.pickrow!);
      const allOn = visible.length && visible.every((id) => lib.selected.has(id));
      visible.forEach((id) => (allOn ? lib.selected.delete(id) : lib.selected.add(id)));
    } else if (op === 'move') {
      const f = await chooseFolder();
      if (f === undefined) return;
      sel.forEach((t) => (f ? (t.folder = f) : delete t.folder));
      await saveTracks(sel);
      toast(`${sel.length} track${sel.length === 1 ? '' : 's'} moved ${f ? `to “${f}”` : 'out of folders'}`);
      lib.selected.clear();
    } else if (op === 'activity') {
      const a = await chooseActivity();
      if (a === undefined) return;
      sel.forEach((t) => (a ? (t.activity = a) : delete t.activity));
      await saveTracks(sel);
      toast(`Activity set for ${sel.length} track${sel.length === 1 ? '' : 's'}`);
    } else if (op === 'show' || op === 'hide') {
      sel.forEach((t) => (t.visible = op === 'show'));
      await saveTracks(sel);
    } else if (op === 'delete') {
      if (!(await confirmDialog(`Delete ${sel.length} track${sel.length === 1 ? '' : 's'}?`, 'They and their original files are removed from this device.'))) return;
      for (const t of sel) await del('tracks', t.id);
      tracks = tracks.filter((t) => !lib.selected.has(t.id));
      mv.setTracks(tracks);
      lib.selected.clear();
    }
    render();
  }));
}

function fitTrack(t: Track) {
  const b = trackBounds(t);
  if (!b) return;
  const sheetH = sheet.classList.contains('open') && innerWidth < 760 ? sheet.offsetHeight : 0;
  map.fitBounds([[b[0], b[1]], [b[2], b[3]]], {
    padding: { top: 80, left: innerWidth >= 760 ? 420 : 30, right: 60, bottom: sheetH + 20 },
    maxZoom: 15,
    duration: 600,
  });
}

function openTrack(id: string, fit = true) {
  openTrackId = id;
  const t = tracks.find((x) => x.id === id);
  if (!t) return;
  if (!t.visible) { t.visible = true; put('tracks', t); mv.setTracks(tracks); }
  showSheet('track');
  if (fit) requestAnimationFrame(() => fitTrack(t));
}

// Terrain slope along each track, computed once per session.
const seriesCache = new Map<string, Series & { maxSlope: number | null }>();
async function trackSeriesWithSlope(t: Track) {
  const key = t.id + ':' + t.segments.reduce((n, s) => n + s.length, 0);
  const hit = seriesCache.get(key);
  if (hit) return hit;
  const s = trackSeries(t);
  const { slope, ele } = await sampleMany(s.ll, 14);
  s.s = smoothSlopes(slope);
  s.e = s.e.map((e, i) => (e != null ? e : Number.isFinite(ele[i]) ? ele[i] : null));
  const finite = slope.filter(Number.isFinite);
  const out = { ...s, maxSlope: finite.length ? Math.max(...finite) : null };
  seriesCache.set(key, out);
  return out;
}

const SWATCHES = ['#e6194b', '#ff7f00', '#f5c400', '#00a86b', '#00b5c8', '#3c78ff', '#a035d6', '#d6338a', '#5b6b7c'];

function renderTrack() {
  const t = tracks.find((x) => x.id === openTrackId);
  if (!t) return showSheet('tracks');
  $('#sheet-title').textContent = t.name;
  const body = $('#sheet-body');
  if (t.source === 'pins') {
    body.innerHTML = `
      ${t.waypoints.length ? '' : '<div class="empty">Tap the pin button on the map to drop a waypoint at the crosshair.</div>'}
      <div class="group">${t.waypoints.map((w, i) => wptRow(w, i, true)).join('')}</div>`;
    bindWpts(t);
    return;
  }
  const s = t.stats;
  // Some files carry timestamps spanning days (merged or re-saved tracks): then
  // first-to-last isn't the outing's length, so show the time spent moving.
  const odd = !!s.duration && s.duration > 20 * 3600e3 && !!s.movingTime && s.movingTime < s.duration / 2;
  const timeVal = odd ? fmtDuration(s.movingTime) : s.duration ? fmtDuration(s.duration) : '–';
  const ext = esc((t.fileName || '').split('.').pop()?.toUpperCase() || 'file');
  const act = activity(t.activity);
  body.innerHTML = `
    <div class="tmeta">
      <button class="mchip ${t.folder ? '' : 'unset'}" id="t-folder">${ICONS.folder}<span>${t.folder ? esc(t.folder) : 'Add to folder'}</span></button>
      <button class="mchip ${act ? '' : 'unset'}" id="t-activity"><i class="emoji">${act ? act.icon : '🏷️'}</i><span>${act ? act.label : 'Set activity'}</span></button>
      <button class="mchip ${t.notes ? '' : 'unset'}" id="t-notes"><i class="emoji">📝</i><span>${t.notes ? 'Notes' : 'Add notes'}</span></button>
    </div>
    <div class="tstats">
      <div><b>${fmtDist(s.distance, units())}</b><small>distance</small></div>
      <div><b>↑ ${fmtEle(s.gain, units())}</b><small>gain</small></div>
      <div><b>↓ ${fmtEle(s.loss, units())}</b><small>loss</small></div>
      <div><b>${fmtEle(s.maxEle, units())}</b><small>high point</small></div>
      <div><b id="t-steep">…</b><small>steepest terrain</small></div>
      <div><b>${timeVal}</b><small>${odd ? 'moving · ' : ''}${s.start ? new Date(s.start).toLocaleDateString() : 'time'}</small></div>
    </div>
    <div class="profile-block">
      <div class="profile-wrap"><canvas class="profile" id="profile"></canvas></div>
      <div class="legend small" id="t-legend" hidden>${SLOPE_CLASSES.map((k) => `<span style="background:rgb(${k.color.slice(0, 3).join(',')});${k.min >= 40 ? 'color:#fff' : ''}">${k.min}°</span>`).join('')}<em>terrain steepness</em></div>
    </div>
    <div class="tactions">
      <button id="t-zoom" aria-label="Zoom to track">${ICONS.zoom}<span>Zoom</span></button>
      <button id="t-wx" aria-label="Weather for this track"><i class="emoji">⛅</i><span>Weather</span></button>
      <button id="t-gpx" aria-label="Export GPX">${ICONS.share}<span>Export</span></button>
      ${t.file ? `<button id="t-orig" aria-label="Share original file">${ICONS.file}<span>${ext}</span></button>` : ''}
      <button id="t-color" aria-label="Track colour"><i class="cdot" style="background:${t.color}"></i><span>Colour</span></button>
      <button id="t-rename" aria-label="Rename">${ICONS.edit}<span>Rename</span></button>
      <button id="t-del" class="danger" aria-label="Delete">${ICONS.trash}<span>Delete</span></button>
    </div>
    <div class="swatches" id="t-swatches" hidden>${SWATCHES.map((c) => `<button data-color="${c}" class="${c === t.color ? 'on' : ''}" style="background:${c}" aria-label="Colour ${c}"></button>`).join('')}</div>
    ${t.waypoints.length ? `<div class="group"><h3>Waypoints</h3>${t.waypoints.map((w, i) => wptRow(w, i, false)).join('')}</div>` : ''}
    <div class="note small">${t.fileName ? `From ${esc(t.fileName)} · ` : ''}added ${new Date(t.createdAt).toLocaleDateString()}</div>`;

  const canvas = $<HTMLCanvasElement>('#profile');
  const hover = (ll: [number, number] | null) =>
    mv.setGeo('cursor', ll ? { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: ll } }] } : emptyFC());
  const first = trackSeries(t);
  requestAnimationFrame(() => drawProfile(canvas, first, t.color, units(), hover));
  trackSeriesWithSlope(t).then((ser) => {
    if (openTrackId !== t.id || !document.body.contains(canvas)) return;
    drawProfile(canvas, ser, t.color, units(), hover);
    const legend = document.getElementById('t-legend');
    if (legend) legend.hidden = !ser.s.some((v) => v >= SLOPE_CLASSES[0].min);
    const steep = document.getElementById('t-steep');
    if (steep) steep.textContent = ser.maxSlope != null ? `${Math.round(ser.maxSlope)}°` : '–';
  }).catch(() => { const st = document.getElementById('t-steep'); if (st) st.textContent = '–'; });

  $('#t-zoom').onclick = () => fitTrack(t);
  $('#t-wx').onclick = () => openWeatherTrack(t);
  $('#t-gpx').onclick = () => shareOrDownload(new Blob([toGpx(t)], { type: 'application/gpx+xml' }), safeName(t.name) + '.gpx');
  const orig = document.getElementById('t-orig');
  if (orig) orig.onclick = () => shareOrDownload(t.file!, t.fileName || safeName(t.name));
  $('#t-rename').onclick = async () => {
    const n = await ask('Rename track', t.name);
    if (!n) return;
    t.name = n;
    await put('tracks', t);
    mv.setTracks(tracks);
    render();
  };
  $('#t-folder').onclick = async () => {
    const f = await chooseFolder(t.folder);
    if (f === undefined) return;
    if (f) t.folder = f; else delete t.folder;
    await saveTracks([t]);
    render();
  };
  $('#t-activity').onclick = async () => {
    const a = await chooseActivity(t.activity);
    if (a === undefined) return;
    if (a) t.activity = a; else delete t.activity;
    await saveTracks([t]);
    render();
  };
  $('#t-notes').onclick = async () => {
    const n = await askText(`Notes · ${t.name}`, t.notes ?? '', 'e.g. skimo route, easy; exposed traverse near the top; best in spring snow…');
    if (n === null) return;
    if (n) t.notes = n; else delete t.notes;
    await saveTracks([t]);
    render();
  };
  $('#t-color').onclick = () => { const sw = $('#t-swatches'); sw.hidden = !sw.hidden; };
  body.querySelectorAll<HTMLElement>('[data-color]').forEach((b) => (b.onclick = async () => {
    t.color = b.dataset.color!;
    await put('tracks', t);
    mv.setTracks(tracks);
    render();
  }));
  $('#t-del').onclick = async () => {
    if (!(await confirmDialog(`Delete “${t.name}”?`, 'This removes it and its original file from this device.'))) return;
    await del('tracks', t.id);
    tracks = tracks.filter((x) => x !== t);
    mv.setTracks(tracks);
    showSheet('tracks');
  };
  bindWpts(t);
}

function wptRow(w: Waypoint, i: number, editable: boolean) {
  return `<div class="row">
    <span class="dot"></span>
    <div class="grow" data-wpt="${i}"><div class="title">${esc(w.name)}</div><div class="sub">${w.ele != null ? fmtEle(w.ele, units()) + ' · ' : ''}${fmtCoord(w.lon, w.lat)}</div></div>
    <button class="icon-btn" data-go="${i}" aria-label="Navigate">${ICONS.nav}</button>
    ${editable ? `<button class="icon-btn danger" data-wdel="${i}" aria-label="Delete">${ICONS.trash}</button>` : ''}
  </div>`;
}

function bindWpts(t: Track) {
  const body = $('#sheet-body');
  body.querySelectorAll<HTMLElement>('[data-wpt]').forEach((el) => (el.onclick = () => {
    const w = t.waypoints[+el.dataset.wpt!];
    map.flyTo({ center: [w.lon, w.lat], zoom: Math.max(map.getZoom(), 14) });
  }));
  body.querySelectorAll<HTMLElement>('[data-go]').forEach((el) => (el.onclick = () => {
    const w = t.waypoints[+el.dataset.go!];
    startNav({ lon: w.lon, lat: w.lat, name: w.name, ele: w.ele });
  }));
  body.querySelectorAll<HTMLElement>('[data-wdel]').forEach((el) => (el.onclick = async () => {
    const w = t.waypoints[+el.dataset.wdel!];
    if (!(await confirmDialog(`Delete “${w.name}”?`))) return;
    t.waypoints.splice(+el.dataset.wdel!, 1);
    await put('tracks', t);
    mv.setTracks(tracks);
    render();
  }));
}

async function importFiles(list: FileList | File[]) {
  let added = 0;
  let last: Track | null = null;
  for (const f of Array.from(list)) {
    if (f.name.toLowerCase().endsWith('.pmtiles')) {
      const dt = new DataTransfer();
      dt.items.add(f);
      const inp = $<HTMLInputElement>('#file-map');
      inp.files = dt.files;
      inp.dispatchEvent(new Event('change'));
      continue;
    }
    try {
      const t = await importFile(f, tracks.length);
      if (openSheet === 'tracks' && lib.folder) t.folder = lib.folder;
      if (t.segments.some((sg) => sg.some((p) => p[2] == null)) && (await fillElevation(t.segments)))
        t.stats = computeStats(t.segments);
      await put('tracks', t);
      tracks.unshift(t);
      added++;
      last = t;
    } catch (err: any) {
      toast(`${f.name}: ${err.message || err}`, { ms: 5000 });
    }
  }
  mv.setTracks(tracks);
  if (added === 1 && last) openTrack(last.id);
  else if (added) {
    const ids = tracks.slice(0, added).map((t) => t.id); // just imported (newest first)
    const into = lib.folder && openSheet === 'tracks' ? lib.folder : null;
    showSheet('tracks');
    toast(`Imported ${added} files${into ? ` into “${into}”` : ''}`, into ? {} : {
      action: 'Put in folder',
      onAction: async () => {
        const f = await chooseFolder();
        if (!f) return;
        const ts = tracks.filter((t) => ids.includes(t.id));
        ts.forEach((t) => (t.folder = f));
        await saveTracks(ts);
        lib.folder = f;
        render();
      },
    });
  }
}

$<HTMLInputElement>('#file-tracks').onchange = (e) => {
  const input = e.target as HTMLInputElement;
  if (input.files?.length) importFiles(input.files);
  input.value = '';
};
document.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragging'); });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
document.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  if (e.dataTransfer?.files?.length) importFiles(e.dataTransfer.files);
});

// ---------- Waypoints ----------
$('#fab-pin').onclick = async () => {
  const c = map.getCenter();
  const s = await sampleTerrain(c.lng, c.lat, 14).catch(() => null);
  const pins = pinsTrack();
  haptic();
  const name = await ask('New waypoint', `Waypoint ${pins.waypoints.length + 1}`);
  if (name == null) return;
  pins.waypoints.push({ lon: c.lng, lat: c.lat, ele: s ? Math.round(s.elevation) : null, name });
  pins.visible = true;
  await put('tracks', pins);
  mv.setTracks(tracks);
  toast(`Saved “${name}”`);
  if (openSheet === 'tracks') render();
};

function waypointPopup(f: maplibregl.MapGeoJSONFeature) {
  const p = f.properties as any;
  const t = tracks.find((x) => x.id === p.id);
  const w = t?.waypoints[p.i];
  if (!t || !w) return;
  const el = document.createElement('div');
  el.className = 'pop';
  el.innerHTML = `<div class="pop-title">${esc(w.name)}</div>
    <div class="pop-sub">${w.ele != null ? fmtEle(w.ele, units()) + ' · ' : ''}${fmtCoord(w.lon, w.lat)}</div>
    ${w.desc ? `<div class="pop-desc">${esc(w.desc)}</div>` : ''}
    <div class="pop-btns"><button class="btn small primary" data-a="nav">${ICONS.nav} Go to</button>
    <button class="btn small" data-a="wx">Weather</button>
    ${t.source === 'pins' ? `<button class="btn small" data-a="ren">Rename</button><button class="btn small danger" data-a="del">Delete</button>` : ''}</div>`;
  const pop = new maplibregl.Popup({ offset: 12, closeButton: false, maxWidth: '260px' }).setLngLat([w.lon, w.lat]).setDOMContent(el).addTo(map);
  el.querySelector<HTMLElement>('[data-a=nav]')!.onclick = () => { pop.remove(); startNav({ lon: w.lon, lat: w.lat, name: w.name, ele: w.ele }); };
  el.querySelector<HTMLElement>('[data-a=wx]')!.onclick = () => { pop.remove(); openWeatherPoint({ lon: w.lon, lat: w.lat, ele: w.ele, label: w.name }, `Weather · ${w.name}`); };
  const ren = el.querySelector<HTMLElement>('[data-a=ren]');
  if (ren) ren.onclick = async () => {
    pop.remove();
    const n = await ask('Rename waypoint', w.name);
    if (!n) return;
    w.name = n;
    await put('tracks', t);
    mv.setTracks(tracks);
  };
  const delBtn = el.querySelector<HTMLElement>('[data-a=del]');
  if (delBtn) delBtn.onclick = async () => {
    pop.remove();
    if (!(await confirmDialog(`Delete “${w.name}”?`))) return;
    t.waypoints.splice(p.i, 1);
    await put('tracks', t);
    mv.setTracks(tracks);
  };
}

// ---------- Navigate to a waypoint ----------
const nav = new Navigator();
let navEle: number | null = null;
let navEleAt = 0;
function startNav(t: NavTarget) {
  haptic();
  showSheet(null);
  nav.start(t);
  geolocate.trigger();
}
function updateNav() {
  const bar = $('#navbar');
  bar.hidden = !nav.target;
  document.body.classList.toggle('navigating', !!nav.target);
  if (!nav.target) { mv.setGeo('nav', emptyFC()); return; }
  $('#nav-name').textContent = nav.target.name;
  const info = nav.info();
  if (!info) {
    $('#nav-detail').textContent = nav.error ? `GPS: ${nav.error}` : 'Waiting for GPS…';
    $('#nav-arrow').innerHTML = ICONS.nav;
    $('#nav-arrow').style.transform = '';
    mv.setGeo('nav', emptyFC());
    return;
  }
  // Elevation where you are, from terrain data (GPS altitude is often poor).
  if (Date.now() - navEleAt > 10000) {
    navEleAt = Date.now();
    sampleTerrain(info.here[0], info.here[1], 14).then((s) => { navEle = s?.elevation ?? nav.pos?.coords.altitude ?? null; updateNav(); }).catch(() => {});
  }
  const climb = nav.target.ele != null && navEle != null ? nav.target.ele - navEle : null;
  const arrived = info.distance < Math.max(25, info.accuracy);
  $('#nav-detail').innerHTML = arrived
    ? '<b>You’ve arrived</b>'
    : `<b>${fmtDist(info.distance, units())}</b> · ${Math.round(info.bearing)}° ${cardinal(info.bearing)}` +
      (climb != null && Math.abs(climb) >= 10 ? ` · ${climb > 0 ? '↑' : '↓'} ${fmtEle(Math.abs(climb), units())}` : '');
  $('#nav-arrow').innerHTML = `<svg viewBox="0 0 24 24" width="26" height="26"><path d="M12 2 19 21 12 17 5 21Z" fill="currentColor"/></svg>`;
  $('#nav-arrow').style.transform = `rotate(${info.bearing - map.getBearing()}deg)`;
  mv.setGeo('nav', { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [info.here, info.there] } }] });
}
nav.onUpdate = updateNav;
map.on('rotate', () => nav.target && updateNav());
$('#nav-stop').onclick = () => { nav.stop(); haptic(); };
$('#navbar').onclick = (e) => {
  if ((e.target as HTMLElement).closest('button') || !nav.target) return;
  const info = nav.info();
  if (info) map.fitBounds(new maplibregl.LngLatBounds(info.here, info.here).extend(info.there), { padding: 90, maxZoom: 16 });
  else map.flyTo({ center: [nav.target.lon, nav.target.lat] });
};

// ---------- Route planner ----------
const planner = new Planner(mv);
kv.get<boolean>('followTrails').then((v) => { if (v != null) { planner.followTrails = v; updatePlan(); } });
function updatePlan() {
  const p = $('#planpanel');
  p.hidden = !planner.active;
  $('#fab-plan').classList.toggle('on', planner.active);
  document.body.classList.toggle('planning', planner.active);
  if (!planner.active) return;
  const r = planner.result;
  const n = planner.pts.length;
  $('#plan-hint').textContent = n === 0 ? 'Tap the map to add points' : n === 1 ? 'Tap to add the next point'
    : planner.routing ? 'Finding trail…' : planner.busy ? 'Measuring…' : 'Drag points to adjust';
  const tb = $('#pl-trails');
  tb.classList.toggle('on', planner.followTrails);
  tb.setAttribute('aria-pressed', String(planner.followTrails));
  tb.innerHTML = (planner.followTrails ? '✓ ' : '') + 'Follow trails';
  const src = planner.sources();
  const bits: string[] = [];
  if (src.has('brouter')) bits.push('on trails (BRouter, online)');
  if (src.has('osm')) bits.push('on trails (OpenStreetMap data on this phone)');
  if (src.has('line-wanted')) bits.push(navigator.onLine
    ? 'dashed: no trail found nearby, drawn straight'
    : 'dashed: no offline trail data here. Download this area with “Trails” for offline routing');
  $('#pl-src').textContent = n > 1 && planner.followTrails && bits.length ? 'Route ' + bits.join(' · ') : '';
  $('#pl-dist').textContent = r ? fmtDist(r.distance, units()) : '–';
  $('#pl-gain').textContent = r ? fmtEle(r.gain, units()) : '–';
  $('#pl-loss').textContent = r ? fmtEle(r.loss, units()) : '–';
  const ms = r?.maxSlope;
  const cls = ms != null ? SLOPE_CLASSES.find((k) => ms >= k.min && ms < k.max) : null;
  $('#pl-slope').innerHTML = ms != null ? `<span class="slope-chip" style="background:${cls ? `rgb(${cls.color.slice(0, 3).join(',')})` : 'var(--chip)'};color:${cls && cls.min >= 40 ? '#fff' : 'var(--ink)'}">${Math.round(ms)}°</span>` : '–';
  $('#pl-note').textContent = r && r.over30 > 0 ? `Crosses ${fmtDist(r.over30, units())} of terrain 30° or steeper` : r ? 'Stays on terrain under 30°' : '';
  $<HTMLButtonElement>('#pl-undo').disabled = n === 0;
  $<HTMLButtonElement>('#pl-clear').disabled = n === 0;
  $<HTMLButtonElement>('#pl-save').disabled = !r || planner.busy || planner.routing > 0;
}
planner.onChange = updatePlan;
$('#fab-plan').onclick = () => {
  haptic();
  if (planner.active) return planner.stop();
  showSheet(null);
  $('#recpanel').hidden = true;
  planner.start();
};
$('#pl-undo').onclick = () => planner.undo();
$('#pl-trails').onclick = () => {
  haptic(5);
  planner.setFollowTrails(!planner.followTrails);
  kv.set('followTrails', planner.followTrails);
};
$('#pl-clear').onclick = () => planner.clear();
$('#pl-close').onclick = async () => {
  if (planner.pts.length > 1 && !(await confirmDialog('Discard this route?', '', 'Discard'))) return;
  planner.stop();
};
$('#pl-save').onclick = async () => {
  const r = planner.result;
  if (!r) return;
  const name = await ask('Save route', `Route ${new Date().toLocaleDateString()}`);
  if (name == null) return;
  const t: Track = {
    id: uid(), name, source: 'planned', segments: [r.points], waypoints: [], color: '#7b2ff7',
    visible: true, createdAt: Date.now(), stats: computeStats([r.points]),
  };
  await put('tracks', t);
  tracks.unshift(t);
  mv.setTracks(tracks);
  planner.stop();
  haptic(30);
  openTrack(t.id, false);
};

// ---------- Map taps ----------
map.on('click', (e) => {
  if (planner.active) {
    haptic(5);
    planner.add([e.lngLat.lng, e.lngLat.lat]);
    return;
  }
  const feats = map.queryRenderedFeatures(
    [[e.point.x - 10, e.point.y - 10], [e.point.x + 10, e.point.y + 10]],
    { layers: ['waypoints', 'tracks'] },
  );
  const f = feats.find((x) => x.layer.id === 'waypoints') || feats[0];
  if (!f) return;
  if (f.layer.id === 'waypoints') waypointPopup(f);
  else openTrack((f.properties as any).id, false);
});

// ---------- Recording ----------
const rec = new Recorder();
let recDemEle: number | null = null;
function updateRecordingLine() {
  const segs = rec.segments.filter((s) => s.length > 1);
  mv.setGeo('recording', segs.length ? {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: segs.map((s) => s.map((p) => [p[0], p[1]])) } }],
  } : emptyFC());
}
function updateRecPanel() {
  const st = computeStats(rec.segments);
  const elapsed = rec.startedAt ? Date.now() - rec.startedAt : 0;
  $('#rec-time').textContent = rec.state === 'idle' ? '0:00' : fmtDuration(elapsed);
  $('#rec-dist').textContent = fmtDist(st.distance, units());
  $('#rec-gain').textContent = fmtEle(st.gain, units());
  $('#rec-ele').textContent = fmtEle(recDemEle ?? rec.lastFix?.coords.altitude ?? null, units());
  $('#rec-toggle').textContent = rec.state === 'recording' ? 'Pause' : rec.state === 'paused' ? 'Resume' : 'Start';
  $('#rec-stop').hidden = rec.state === 'idle';
  $('#rec-discard').hidden = rec.state === 'idle';
  $('#btn-record').classList.toggle('recording', rec.state === 'recording');
  $('#btn-record').classList.toggle('paused', rec.state === 'paused');
  const acc = rec.lastFix?.coords.accuracy;
  $('#rec-msg').textContent =
    rec.state === 'recording'
      ? acc ? `GPS ±${Math.round(acc)} m${acc > 50 ? ' · waiting for a better fix' : ''}` : 'Waiting for GPS…'
      : rec.state === 'paused' ? 'Paused'
      : rec.background ? 'Keeps recording with the screen off' : 'Keep Couloir open; the screen stays on';
}
let lastEleSample = 0;
rec.onUpdate = () => {
  updateRecPanel();
  updateRecordingLine();
  const f = rec.lastFix;
  if (f && Date.now() - lastEleSample > 5000) {
    lastEleSample = Date.now();
    sampleTerrain(f.coords.longitude, f.coords.latitude, 14).then((s) => { if (s) { recDemEle = s.elevation; updateRecPanel(); } }).catch(() => {});
  }
};
rec.onError = (m) => ($('#rec-msg').textContent = m);
setInterval(() => rec.state === 'recording' && updateRecPanel(), 1000);
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && rec.reacquireWake());

$('#btn-record').onclick = () => {
  haptic(5);
  if (planner.active) planner.stop();
  const p = $('#recpanel');
  p.hidden = !p.hidden;
  if (!p.hidden) showSheet(null);
  updateRecPanel();
};
$('#rec-hide').onclick = () => ($('#recpanel').hidden = true);
$('#rec-toggle').onclick = () => {
  haptic(25);
  if (rec.state === 'recording') rec.pause();
  else {
    rec.start();
    geolocate.trigger();
  }
};
$('#rec-stop').onclick = async () => {
  const name = await ask('Save recording', `Track ${new Date(rec.startedAt || Date.now()).toLocaleDateString()}`);
  if (name === null) return;
  const segs = await rec.stop();
  if (!segs.length) return toast('Nothing recorded (no GPS points)');
  await fillElevation(segs);
  const t: Track = {
    id: uid(), name, source: 'recorded', segments: segs, waypoints: [],
    color: pickColor(tracks.length), visible: true, createdAt: Date.now(), stats: computeStats(segs),
  };
  await put('tracks', t);
  tracks.unshift(t);
  mv.setTracks(tracks);
  $('#recpanel').hidden = true;
  haptic(30);
  openTrack(t.id);
};
$('#rec-discard').onclick = async () => {
  if (await confirmDialog('Discard this recording?', 'The track will be lost.', 'Discard')) await rec.discard();
};
if (await rec.restore()) {
  $('#recpanel').hidden = false;
  toast('Your unfinished recording was restored. Tap Resume to continue.', { ms: 6000 });
}
await nav.restore();

// ---------- Settings ----------
function settingsHtml() {
  return `
  <div class="group"><h3>Units</h3>
    <div class="seg" id="set-units">
      <button data-u="metric" class="${layers.units === 'metric' ? 'on' : ''}">Metric · m, km</button>
      <button data-u="imperial" class="${layers.units === 'imperial' ? 'on' : ''}">Imperial · ft, mi</button>
    </div>
  </div>
  <div class="group"><h3>Custom base map</h3>
    <div class="field"><span>XYZ tile URL with {z}/{x}/{y}, e.g. from a provider you have a key for</span>
      <input id="set-custom" placeholder="https://…/{z}/{x}/{y}.png" value="${esc(customBasemap)}" autocapitalize="off" autocorrect="off" spellcheck="false"></div>
  </div>
  <div class="group"><h3>Elevation data</h3>
    <div class="field"><span>Terrarium-encoded elevation tiles. Slope, aspect, hillshade, contours and 3D all use these.</span>
      <input id="set-dem" value="${esc(demUrl)}" autocapitalize="off" autocorrect="off" spellcheck="false"></div>
  </div>
  <button class="btn primary wide" id="set-save">Save & reload</button>
  <div class="group"><h3>Storage</h3>
    <button class="btn" id="set-clear">Clear browsing cache</button>
    <div class="note">Removes map tiles kept from casual browsing. Offline areas you downloaded are kept.</div>
  </div>
  ${isNative ? `<div class="group"><h3>App</h3>
    <div class="row"><div class="grow"><div class="title">Couloir for Android</div><div class="sub" id="app-version">Version…</div></div>
      <button class="btn small" id="set-update">Check for updates</button></div>
  </div>` : ''}
  <div class="group about"><h3>About</h3>
    <p><b>Couloir</b> works with no signal: maps you've downloaded, your tracks and files, GPS, and all terrain analysis stay on this device.</p>
    <p class="warn">Slope angle comes from ~10–30 m elevation data and can miss small steep features such as cliff bands, rollovers and gully walls. It is not an avalanche forecast: check your local avalanche centre and use your own judgement.</p>
    <p class="note">Data: © OpenStreetMap contributors · OpenTopoMap (CC-BY-SA) · OpenSnowMap · Terrain Tiles on AWS (SRTM, USGS NED/3DEP, EU-DEM, ETOPO1 and others).</p>
  </div>`;
}
function bindSettings() {
  let u = layers.units;
  document.querySelectorAll<HTMLElement>('#set-units button').forEach((b) => (b.onclick = () => {
    u = b.dataset.u as LayerState['units'];
    document.querySelectorAll('#set-units button').forEach((x) => x.classList.toggle('on', x === b));
  }));
  $('#set-save').onclick = async () => {
    const custom = $<HTMLInputElement>('#set-custom').value.trim();
    const dem = $<HTMLInputElement>('#set-dem').value.trim() || DEFAULT_DEM_URL;
    if (custom && !['{z}', '{x}', '{y}'].every((k) => custom.includes(k))) return toast('Tile URL must contain {z}, {x} and {y}');
    layers.units = u;
    await kv.set('customBasemap', custom);
    await kv.set('demUrl', dem);
    if (custom && custom !== customBasemap) layers.basemap = 'custom';
    if (!custom && layers.basemap === 'custom') layers.basemap = DEFAULT_LAYERS.basemap;
    await saveLayers();
    location.reload();
  };
  if (isNative) {
    currentBuild().then((b) => { const el = document.getElementById('app-version'); if (el) el.textContent = `Version 1.0.${b} · updates come from GitHub`; });
    $('#set-update').onclick = () => checkForUpdate(true);
  }
  $('#set-clear').onclick = async () => {
    await clearBrowseCache();
    toast('Browsing cache cleared');
  };
}

// ---------- first run ----------
if (!(await kv.get('welcomed'))) {
  const wrap = document.createElement('div');
  wrap.className = 'modal-wrap';
  wrap.innerHTML = `<div class="modal welcome">
    <div class="welcome-icon"><img src="./icons/icon.svg" alt=""></div>
    <h2>Couloir</h2>
    <p class="lead">Backcountry maps that work with no signal.</p>
    <ul>
      <li>${ICONS.download}<span><b>Download before you go.</b> Frame your trip on the map, then save it in <i>Offline</i>.</span></li>
      <li>${ICONS.slope}<span><b>Slope angle & winter layers</b> are computed on your phone, so they work anywhere you've downloaded terrain.</span></li>
      <li>${ICONS.tracks}<span><b>Bring your GPX & FIT files</b>, record tracks, plan routes and drop waypoints.</span></li>
    </ul>
    <button class="btn primary wide" id="welcome-go">Get started</button>
  </div>`;
  document.body.appendChild(wrap);
  requestAnimationFrame(() => wrap.classList.add('show'));
  wrap.querySelector<HTMLElement>('#welcome-go')!.onclick = () => {
    kv.set('welcomed', true);
    wrap.classList.remove('show');
    setTimeout(() => wrap.remove(), 200);
  };
}

// ---------- helpers ----------
// Fill in missing elevations (no GPS altitude, or a file without <ele>) from the
// on-device terrain data, so gain/loss and the profile still work offline.
async function fillElevation(segs: Track['segments']): Promise<boolean> {
  const missing: [number, number][] = [];
  segs.forEach((seg) => seg.forEach((p) => p[2] == null && missing.push([p[0], p[1]])));
  if (!missing.length) return false;
  const { ele } = await sampleMany(missing, 14).catch(() => ({ ele: [] as number[] }));
  let k = 0, changed = false;
  segs.forEach((seg) => seg.forEach((p) => {
    if (p[2] != null) return;
    const e = ele[k++];
    if (Number.isFinite(e)) { p[2] = Math.round(e * 10) / 10; changed = true; }
  }));
  return changed;
}
function safeName(s: string) {
  return s.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'track';
}

// Re-estimate the download size as the map moves while the Offline sheet is open.
map.on('moveend', debounce(() => { checkCoverage(); if (openSheet === 'offline' && !dl) render(); }, 300));

// ---------- service worker (offline app + tile cache) ----------
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW registration failed', e));
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) toast('Couloir was updated', { action: 'Reload', onAction: () => location.reload() });
    else toast('Couloir is ready to work offline');
  });
}
navigator.storage?.persist?.();

// Android back button: close the topmost thing that's open.
onBackButton(() => {
  const modal = document.querySelector<HTMLElement>('.modal-wrap.show');
  if (modal) { (modal.querySelector('[data-x]') as HTMLElement | null)?.click(); return true; }
  if (document.querySelector('.maplibregl-popup')) { document.querySelectorAll('.maplibregl-popup').forEach((p) => p.remove()); return true; }
  if (openSheet === 'weather' && wx?.trackId) { openTrack(wx.trackId, false); return true; }
  if (openSheet === 'track') { showSheet('tracks'); return true; }
  if (openSheet === 'tracks' && lib.selecting) { lib.selecting = false; lib.selected.clear(); render(); return true; }
  if (openSheet === 'tracks' && lib.folder) { lib.folder = null; render(); return true; }
  if (openSheet) { showSheet(null); return true; }
  if (planner.active) { $('#pl-close').click(); return true; }
  if (!$('#recpanel').hidden) { $('#recpanel').hidden = true; return true; }
  return false;
});

// Tracks imported before activity types existed: detect them once, from the
// original file the app kept (FIT sport, GPX <type>) or from the track name.
(async () => {
  let found = 0;
  for (const t of tracks) {
    if (t.activity || t.activityChecked || t.source === 'pins') continue;
    let a: ActivityId | undefined;
    try {
      if (t.file && (t.source === 'gpx' || t.source === 'fit')) a = (await importFile(new File([t.file], t.fileName || 'track'), 0)).activity;
    } catch { /* unreadable original: fall back to the name */ }
    a ??= activityFromText(t.name);
    t.activityChecked = true;
    if (a) { t.activity = a; found++; }
    await put('tracks', t);
  }
  if (found && openSheet === 'tracks') render();
})();

// Last: everything above is initialised before the map-ready work runs
// (startup awaits can let the map finish loading part-way through this file).
mv.ready.then(() => {
  mv.setTracks(tracks);
  updateRecordingLine();
  updateReadout();
  applyLayers();
});

// Android app: GPX/FIT files opened with Couloir or shared to it get imported.
onIncomingFiles((files, errors) => {
  errors.forEach((m) => toast(m, { ms: 6000 }));
  if (files.length) importFiles(files);
});

// Android app: offer new versions (checks GitHub once the app has settled).
setTimeout(() => checkForUpdate(), 4000);
// ...and whenever you come back to it: Android can keep the app alive for days.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') setTimeout(() => checkForUpdate(), 1500); });

// handle for automated tests
(window as any).couloir = { map, mv, sampleTerrain, planner, nav };
