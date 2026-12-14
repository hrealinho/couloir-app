import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { MapView, DEFAULT_LAYERS, registerMapFile, inspectPmtiles, emptyFC, type LayerState, type MapFile } from './map';
import { BASEMAPS, PISTES, DEFAULT_DEM_URL, DEM_MAXZOOM, SLOPE_CLASSES, ASPECT_COLORS, ASPECT_NAMES } from './sources';
import { configureTerrain, sampleTerrain } from './terrain';
import { getAll, put, del, kv, uid } from './db';
import { importFile, toGpx, trackBounds, computeStats, pickColor, type Track } from './tracks';
import { Recorder } from './recorder';
import { drawProfile } from './profile';
import { planUrls, downloadRegion, deleteRegion, storageInfo, clearBrowseCache, type Region, type LayerPlan, type BBox } from './offline';
import { fmtDist, fmtEle, fmtDuration, fmtBytes, fmtCoord, esc } from './format';

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

// ---------- state ----------
const layers: LayerState = { ...DEFAULT_LAYERS, ...((await kv.get<LayerState>('layers')) ?? {}) };
const demUrl = (await kv.get<string>('demUrl')) || DEFAULT_DEM_URL;
const customBasemap = (await kv.get<string>('customBasemap')) || '';
const view = await kv.get<{ center: [number, number]; zoom: number }>('view');
let tracks: Track[] = (await getAll<Track>('tracks')).sort((a, b) => b.createdAt - a.createdAt);
let regions: Region[] = await getAll<Region>('regions');
let files: MapFile[] = await getAll<MapFile>('files');
files.forEach(registerMapFile);
await configureTerrain(demUrl);

const mv = new MapView($('#map'), layers, demUrl, customBasemap, view);
mv.files = files;
const map = mv.map;
const units = () => layers.units;

const geolocate = new maplibregl.GeolocateControl({
  positionOptions: { enableHighAccuracy: true },
  trackUserLocation: true,
  showAccuracyCircle: true,
});
map.addControl(geolocate, 'top-right');

const saveLayers = () => kv.set('layers', { ...layers });
const saveView = debounce(() => {
  const c = map.getCenter();
  kv.set('view', { center: [c.lng, c.lat], zoom: map.getZoom() });
}, 800);

mv.ready.then(() => {
  mv.setTracks(tracks);
  updateRecordingLine();
});

// ---------- terrain readout at the crosshair ----------
let readSeq = 0;
const updateReadout = debounce(async () => {
  saveView();
  const c = map.getCenter();
  $('#r-coord').textContent = fmtCoord(c.lng, c.lat);
  const seq = ++readSeq;
  const s = await sampleTerrain(c.lng, c.lat, Math.min(map.getZoom() + 1, DEM_MAXZOOM)).catch(() => null);
  if (seq !== readSeq) return;
  if (!s) {
    $('#r-ele').textContent = 'No terrain data';
    $('#r-slope').innerHTML = '';
    return;
  }
  $('#r-ele').textContent = fmtEle(s.elevation, units());
  const cls = SLOPE_CLASSES.find((k) => s.slope >= k.min && s.slope < k.max);
  const bg = cls ? `rgba(${cls.color.slice(0, 3).join(',')},0.85)` : '#e8edf1';
  const fg = cls && cls.min >= 40 ? '#fff' : '#000';
  $('#r-slope').innerHTML =
    `<span class="slope-chip" style="background:${bg};color:${fg}">${Math.round(s.slope)}°</span>` +
    (s.slope >= 5 ? `<span>${ASPECT_NAMES[Math.round(s.aspect / 45) % 8]}</span>` : '');
}, 150);
map.on('move', updateReadout);
mv.ready.then(() => updateReadout());

// ---------- online/offline badge ----------
const net = () => ($('#netstate').hidden = navigator.onLine);
addEventListener('online', net);
addEventListener('offline', net);
net();

// ---------- toast ----------
let toastT: any;
function toast(msg: string, ms = 2800) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => (t.hidden = true), ms);
}

// ---------- sheets ----------
type SheetName = 'layers' | 'offline' | 'tracks' | 'settings' | 'track';
let openSheet: SheetName | null = null;
let openTrackId: string | null = null;

function showSheet(name: SheetName | null) {
  openSheet = name;
  document.querySelectorAll<HTMLElement>('#toolbar [data-sheet]').forEach((b) =>
    b.classList.toggle('active', b.dataset.sheet === name || (name === 'track' && b.dataset.sheet === 'tracks')),
  );
  $('#sheet').hidden = !name;
  mv.setGeo('regions', name === 'offline' ? regionsFC() : emptyFC());
  if (name !== 'track') mv.setGeo('cursor', emptyFC());
  if (name) render();
}

function render() {
  const body = $('#sheet-body');
  const title = $('#sheet-title');
  if (openSheet === 'layers') { title.textContent = 'Map layers'; body.innerHTML = layersHtml(); bindLayers(); }
  else if (openSheet === 'offline') { title.textContent = 'Offline maps'; body.innerHTML = offlineHtml(); bindOffline(); }
  else if (openSheet === 'tracks') { title.textContent = 'Tracks & files'; body.innerHTML = tracksHtml(); bindTracks(); }
  else if (openSheet === 'track') { renderTrack(); }
  else if (openSheet === 'settings') { title.textContent = 'Settings'; body.innerHTML = settingsHtml(); bindSettings(); }
}

document.querySelectorAll<HTMLElement>('#toolbar [data-sheet]').forEach((b) =>
  b.addEventListener('click', () => showSheet(openSheet === b.dataset.sheet ? null : (b.dataset.sheet as SheetName))),
);
$('#sheet-close').onclick = () => showSheet(null);

// ---------- Layers ----------
function toggle(key: keyof LayerState, label: string, sub = '', extra = '') {
  return `<label class="row"><input type="checkbox" data-key="${key}" ${layers[key] ? 'checked' : ''}>
    <div class="grow"><div class="title">${label}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div></label>${extra}`;
}

function layersHtml() {
  const bases = [
    ...BASEMAPS.map((b) => ({ id: b.id, name: b.name })),
    ...(customBasemap ? [{ id: 'custom', name: 'Custom tile URL' }] : []),
    ...files.map((f) => ({ id: 'file:' + f.id, name: `${f.name} (on device)` })),
  ];
  const slopeLegend = `<div class="legend">${SLOPE_CLASSES.map(
    (k) => `<span style="background:rgba(${k.color.slice(0, 3).join(',')},0.8);${k.min >= 40 ? 'color:#fff' : ''}">${k.min}${k.max > 90 ? '+' : '–' + k.max}°</span>`,
  ).join('')}</div>`;
  const aspectLegend = `<div class="legend">${ASPECT_COLORS.map(
    (c, i) => `<span style="background:rgb(${c.join(',')});color:#fff">${ASPECT_NAMES[i]}</span>`,
  ).join('')}</div>`;
  return `
  <div class="group"><h3>Avalanche terrain</h3>
    ${toggle('slope', 'Slope angle', 'Shaded from 27°, computed on the device from elevation data', slopeLegend +
      `<div class="field" style="margin-left:30px">Opacity <input type="range" min="0.2" max="1" step="0.05" value="${layers.slopeOpacity}" id="slope-op"></div>`)}
    ${toggle('aspect', 'Slope aspect', 'Direction slopes face (slopes over 20°)', aspectLegend)}
  </div>
  <div class="group"><h3>Winter</h3>
    ${toggle('winter', 'Winter map', 'Snow-toned topo, blue shading, ski touring routes and pistes')}
    ${toggle('pistes', 'Ski routes overlay only', 'OpenSnowMap: pistes, nordic and ski touring routes from OSM')}
  </div>
  <div class="group"><h3>Terrain</h3>
    ${toggle('hillshade', 'Hillshade')}
    ${toggle('contours', 'Contour lines', layers.units === 'imperial' ? '40 ft at high zoom' : '10–20 m at high zoom')}
    ${toggle('terrain3d', '3D terrain', 'Tilt with two fingers')}
  </div>
  <div class="group"><h3>Base map</h3>
    ${bases.map((b) => `<label class="row"><input type="radio" name="basemap" value="${esc(b.id)}" ${layers.basemap === b.id ? 'checked' : ''}><div class="grow title">${esc(b.name)}</div></label>`).join('')}
    <div class="btns"><button class="btn small" id="add-map-file">Add map file (.pmtiles)…</button></div>
    <div class="note">Raster PMTiles files (e.g. made with <code>pmtiles extract</code>) are read straight from the device: good for large areas.</div>
  </div>`;
}

function bindLayers() {
  document.querySelectorAll<HTMLInputElement>('#sheet-body input[data-key]').forEach((el) =>
    el.addEventListener('change', () => {
      (layers as any)[el.dataset.key!] = el.checked;
      mv.apply();
      saveLayers();
    }),
  );
  document.querySelectorAll<HTMLInputElement>('#sheet-body input[name=basemap]').forEach((el) =>
    el.addEventListener('change', () => {
      layers.basemap = el.value;
      mv.apply();
      saveLayers();
    }),
  );
  $<HTMLInputElement>('#slope-op').oninput = (e) => {
    layers.slopeOpacity = +(e.target as HTMLInputElement).value;
    mv.apply();
    saveLayers();
  };
  $('#add-map-file').onclick = () => $('#file-map').click();
}

$<HTMLInputElement>('#file-map').onchange = async (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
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
    mv.apply();
    saveLayers();
    map.fitBounds(info.bounds as any, { padding: 20 });
    toast(`Added ${f.name} (${fmtBytes(f.size)})`);
    render();
  } catch (err: any) {
    toast(err.message || String(err), 5000);
  }
};

// ---------- Offline ----------
let dl: { region: Region; abort: AbortController } | null = null;
let offMaxZoom = 15;
let offLayers = { base: true, dem: true, pistes: false };
let storage = { usage: 0, quota: 0, persisted: false };

function viewBBox(): BBox {
  const b = map.getBounds();
  return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
}

function currentPlan(): { plan: LayerPlan[]; est: number; urls: string[] } {
  const plan: LayerPlan[] = [];
  const base = mv.basemapDef();
  if (offLayers.base && base) plan.push({ name: base.name, template: base.url, minzoom: 0, maxzoom: Math.min(offMaxZoom, base.maxzoom), buffer: 0 });
  if (offLayers.dem) plan.push({ name: 'Terrain', template: demUrl, minzoom: 0, maxzoom: Math.min(offMaxZoom, DEM_MAXZOOM), buffer: 1 });
  if (offLayers.pistes) plan.push({ name: 'Ski routes', template: PISTES.url, minzoom: 0, maxzoom: Math.min(offMaxZoom, PISTES.maxzoom), buffer: 0 });
  const urls = planUrls(viewBBox(), plan);
  // rough average tile sizes
  let est = 0;
  for (const u of urls) est += u.startsWith(demUrl.split('{')[0]) ? 75e3 : u.includes('opensnowmap') ? 4e3 : 22e3;
  return { plan, est, urls };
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

const MAX_TILES = 40000;
function offlineHtml() {
  const base = mv.basemapDef();
  const { urls, est } = currentPlan();
  const tooMany = urls.length > MAX_TILES;
  const baseNote = BASEMAPS.find((b) => b.id === layers.basemap)?.note;
  return `
  <div class="group"><h3>Download the area on screen</h3>
    ${dl ? `
      <div class="title">${esc(dl.region.name)}</div>
      <div class="progress"><div id="dl-bar"></div></div>
      <div class="sub" id="dl-text"></div>
      <div class="btns"><button class="btn danger" id="dl-cancel">Stop</button></div>` : `
      <div class="field">Name<input id="off-name" value="${esc(defaultRegionName())}"></div>
      <div class="field">Most detail (zoom)
        <select id="off-zoom">${[12, 13, 14, 15, 16, 17].map((z) => `<option value="${z}" ${z === offMaxZoom ? 'selected' : ''}>${z}${z === 15 ? ' (recommended)' : z === 12 ? ' (overview)' : ''}</option>`).join('')}</select></div>
      <label class="row"><input type="checkbox" id="off-base" ${offLayers.base && base ? 'checked' : ''} ${base ? '' : 'disabled'}>
        <div class="grow"><div class="title">Base map</div><div class="sub">${base ? esc(base.name) : 'Current base map is already a file on the device'}</div></div></label>
      <label class="row"><input type="checkbox" id="off-dem" ${offLayers.dem ? 'checked' : ''}>
        <div class="grow"><div class="title">Terrain</div><div class="sub">Needed for slope angle, aspect, hillshade, contours, 3D and elevation</div></div></label>
      <label class="row"><input type="checkbox" id="off-pistes" ${offLayers.pistes ? 'checked' : ''}>
        <div class="grow"><div class="title">Ski routes (winter)</div><div class="sub">OpenSnowMap overlay</div></div></label>
      <div class="sub" style="margin:6px 0">${urls.length.toLocaleString()} tiles · about ${fmtBytes(est)}</div>
      ${tooMany ? `<div class="warn">That's too many tiles. Zoom the map in to a smaller area or lower the detail.</div>` : ''}
      ${baseNote && offLayers.base ? `<div class="note">${esc(baseNote)}</div>` : ''}
      <div class="btns"><button class="btn primary" id="off-go" ${tooMany || !urls.length ? 'disabled' : ''}>Download</button></div>`}
  </div>
  <div class="group"><h3>Saved areas</h3>
    ${regions.length ? regions.map((r) => `
      <div class="row">
        <div class="grow"><div class="title">${esc(r.name)}</div>
          <div class="sub">${r.urls.length.toLocaleString()} tiles · z${r.maxzoom} · ${r.layers.join(', ')}${r.complete ? '' : ` · <b style="color:#b26a00">incomplete (${r.done}/${r.urls.length})</b>`}</div></div>
        <button class="btn small" data-show="${r.id}">Show</button>
        ${r.complete || dl ? '' : `<button class="btn small" data-resume="${r.id}">Resume</button>`}
        <button class="btn small danger" data-del="${r.id}">Delete</button>
      </div>`).join('') : '<div class="note">Nothing saved yet. Pan and zoom so your trip fills the screen, then download.</div>'}
  </div>
  <div class="group"><h3>Storage</h3>
    <div class="sub">Using ${fmtBytes(storage.usage)}${storage.quota ? ` of ${fmtBytes(storage.quota)} available` : ''}.
    ${storage.persisted ? 'Storage is persistent.' : '<b>Storage is not marked persistent.</b> The browser may clear it when space is low; on iPhone, add the app to the Home Screen.'}</div>
    ${files.length ? `<div style="margin-top:8px">${files.map((f) => `<div class="row"><div class="grow"><div class="title">${esc(f.name)}</div><div class="sub">Map file · ${fmtBytes(f.size)} · z${f.minzoom}–${f.maxzoom}</div></div><button class="btn small danger" data-delfile="${f.id}">Delete</button></div>`).join('')}</div>` : ''}
  </div>`;
}

function defaultRegionName() {
  const c = map.getCenter();
  return `Area ${c.lat.toFixed(2)}, ${c.lng.toFixed(2)}`;
}

function bindOffline() {
  storageInfo().then((s) => {
    const changed = s.usage !== storage.usage || s.persisted !== storage.persisted;
    storage = s;
    if (changed && openSheet === 'offline' && !dl) render();
  });
  const q = (id: string) => document.getElementById(id) as HTMLInputElement | null;
  q('off-zoom')?.addEventListener('change', (e) => { offMaxZoom = +(e.target as HTMLSelectElement).value; render(); });
  q('off-base')?.addEventListener('change', (e) => { offLayers.base = (e.target as HTMLInputElement).checked; render(); });
  q('off-dem')?.addEventListener('change', (e) => { offLayers.dem = (e.target as HTMLInputElement).checked; render(); });
  q('off-pistes')?.addEventListener('change', (e) => { offLayers.pistes = (e.target as HTMLInputElement).checked; render(); });
  q('off-go')?.addEventListener('click', () => {
    const { plan, urls } = currentPlan();
    const region: Region = {
      id: uid(), name: q('off-name')!.value.trim() || defaultRegionName(), bbox: viewBBox(), maxzoom: offMaxZoom,
      layers: plan.map((p) => p.name), urls, done: 0, failed: 0, bytes: 0, createdAt: Date.now(), complete: false,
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
    if (!confirm(`Delete offline area "${r.name}"?`)) return;
    await deleteRegion(r, regions);
    regions = regions.filter((x) => x !== r);
    mv.setGeo('regions', regionsFC());
    render();
  }));
  body.querySelectorAll<HTMLElement>('[data-delfile]').forEach((b) => (b.onclick = async () => {
    const f = files.find((x) => x.id === b.dataset.delfile)!;
    if (!confirm(`Delete map file "${f.name}"?`)) return;
    await del('files', f.id);
    files = files.filter((x) => x !== f);
    mv.files = files;
    if (layers.basemap === 'file:' + f.id) { layers.basemap = DEFAULT_LAYERS.basemap; mv.apply(); saveLayers(); }
    render();
  }));
}

function updateDlProgress() {
  if (!dl) return;
  const r = dl.region;
  const bar = document.getElementById('dl-bar');
  const txt = document.getElementById('dl-text');
  if (bar) bar.style.width = `${(100 * r.done) / Math.max(1, r.urls.length)}%`;
  if (txt) txt.textContent = `${r.done.toLocaleString()} / ${r.urls.length.toLocaleString()} tiles · ${fmtBytes(r.bytes)} downloaded${r.failed ? ` · ${r.failed} failed` : ''}`;
}

async function startDownload(region: Region) {
  if (!navigator.onLine) return toast('You are offline. Downloads need a connection.');
  navigator.storage?.persist?.();
  dl = { region, abort: new AbortController() };
  mv.setGeo('regions', regionsFC());
  render();
  const throttled = throttle(updateDlProgress, 250);
  await downloadRegion(region, throttled, dl.abort.signal);
  dl = null;
  toast(region.complete ? `"${region.name}" is ready offline` : `"${region.name}" stopped: ${region.done}/${region.urls.length} tiles${region.failed ? `, ${region.failed} failed` : ''}`, 4000);
  if (openSheet === 'offline') render();
}

// ---------- Tracks ----------
function statLine(t: Track) {
  const s = t.stats;
  const bits = [];
  if (s.distance) bits.push(fmtDist(s.distance, units()));
  if (s.gain) bits.push('↑ ' + fmtEle(s.gain, units()));
  if (s.duration) bits.push(fmtDuration(s.duration));
  if (t.waypoints.length) bits.push(`${t.waypoints.length} waypoint${t.waypoints.length > 1 ? 's' : ''}`);
  bits.push(t.source.toUpperCase());
  return bits.join(' · ');
}

function tracksHtml() {
  return `
  <div class="btns">
    <button class="btn primary" id="tr-import">Import GPX / FIT…</button>
    <button class="btn" id="tr-all">${tracks.some((t) => t.visible) ? 'Hide all' : 'Show all'}</button>
  </div>
  <div class="note">Files are stored on this device, originals included. You can also drop files onto the map.</div>
  <div class="group">
  ${tracks.length ? tracks.map((t) => `
    <div class="row">
      <input type="checkbox" data-vis="${t.id}" ${t.visible ? 'checked' : ''}>
      <span class="swatch" style="background:${t.color}"></span>
      <div class="grow" data-open="${t.id}" style="cursor:pointer"><div class="title">${esc(t.name)}</div><div class="sub">${statLine(t)}</div></div>
      <button class="btn small" data-open="${t.id}">›</button>
    </div>`).join('') : '<div class="note">No tracks yet.</div>'}
  </div>`;
}

function bindTracks() {
  $('#tr-import').onclick = () => $('#file-tracks').click();
  $('#tr-all').onclick = async () => {
    const show = !tracks.some((t) => t.visible);
    for (const t of tracks) { t.visible = show; await put('tracks', t); }
    mv.setTracks(tracks);
    render();
  };
  const body = $('#sheet-body');
  body.querySelectorAll<HTMLInputElement>('[data-vis]').forEach((el) => (el.onchange = async () => {
    const t = tracks.find((x) => x.id === el.dataset.vis)!;
    t.visible = el.checked;
    await put('tracks', t);
    mv.setTracks(tracks);
  }));
  body.querySelectorAll<HTMLElement>('[data-open]').forEach((el) => (el.onclick = () => openTrack(el.dataset.open!)));
}

function openTrack(id: string, fit = true) {
  openTrackId = id;
  const t = tracks.find((x) => x.id === id);
  if (!t) return;
  if (!t.visible) { t.visible = true; put('tracks', t); mv.setTracks(tracks); }
  showSheet('track');
  if (fit) {
    const b = trackBounds(t);
    if (b) map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: { top: 60, left: 30, right: 30, bottom: Math.min(innerHeight * 0.6, 420) }, maxZoom: 15 });
  }
}

function renderTrack() {
  const t = tracks.find((x) => x.id === openTrackId);
  if (!t) return showSheet('tracks');
  const s = t.stats;
  $('#sheet-title').textContent = t.name;
  $('#sheet-body').innerHTML = `
    <div class="stats">
      <div><b>${fmtDist(s.distance, units())}</b><small>distance</small></div>
      <div><b>${fmtEle(s.gain, units())}</b><small>gain</small></div>
      <div><b>${fmtEle(s.loss, units())}</b><small>loss</small></div>
      <div><b>${fmtEle(s.maxEle, units())}</b><small>high point</small></div>
      <div><b>${fmtEle(s.minEle, units())}</b><small>low point</small></div>
      <div><b>${fmtDuration(s.duration)}</b><small>${s.start ? new Date(s.start).toLocaleDateString() : 'duration'}</small></div>
    </div>
    <canvas class="profile" id="profile"></canvas>
    <div class="btns">
      <button class="btn" id="t-back">‹ All tracks</button>
      <button class="btn" id="t-zoom">Zoom to</button>
      <button class="btn" id="t-gpx">Export GPX</button>
      ${t.file ? `<button class="btn" id="t-orig">Original ${esc((t.fileName || '').split('.').pop()?.toUpperCase() || '')}</button>` : ''}
      <button class="btn" id="t-rename">Rename</button>
      <input type="color" id="t-color" value="${t.color}" style="width:44px;height:38px;border:0;background:none">
      <button class="btn danger" id="t-del">Delete</button>
    </div>
    ${t.waypoints.length ? `<div class="group"><h3>Waypoints</h3>${t.waypoints.map((w, i) => `<div class="row" data-wpt="${i}" style="cursor:pointer"><div class="grow"><div class="title">${esc(w.name)}</div><div class="sub">${w.ele != null ? fmtEle(w.ele, units()) + ' · ' : ''}${fmtCoord(w.lon, w.lat)}</div></div></div>`).join('')}</div>` : ''}
    ${t.fileName ? `<div class="note">Imported from ${esc(t.fileName)} on ${new Date(t.createdAt).toLocaleDateString()}</div>` : ''}`;
  requestAnimationFrame(() =>
    drawProfile($<HTMLCanvasElement>('#profile'), t, units(), (ll) =>
      mv.setGeo('cursor', ll ? { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: ll } }] } : emptyFC()),
    ),
  );
  $('#t-back').onclick = () => showSheet('tracks');
  $('#t-zoom').onclick = () => openTrack(t.id, true);
  $('#t-gpx').onclick = () => download(new Blob([toGpx(t)], { type: 'application/gpx+xml' }), safeName(t.name) + '.gpx');
  const orig = document.getElementById('t-orig');
  if (orig) orig.onclick = () => download(t.file!, t.fileName || safeName(t.name));
  $('#t-rename').onclick = async () => {
    const n = prompt('Track name', t.name);
    if (!n) return;
    t.name = n.trim();
    await put('tracks', t);
    mv.setTracks(tracks);
    render();
  };
  $<HTMLInputElement>('#t-color').onchange = async (e) => {
    t.color = (e.target as HTMLInputElement).value;
    await put('tracks', t);
    mv.setTracks(tracks);
    render();
  };
  $('#t-del').onclick = async () => {
    if (!confirm(`Delete "${t.name}"? This removes it from the device.`)) return;
    await del('tracks', t.id);
    tracks = tracks.filter((x) => x !== t);
    mv.setTracks(tracks);
    showSheet('tracks');
  };
  $('#sheet-body').querySelectorAll<HTMLElement>('[data-wpt]').forEach((el) => (el.onclick = () => {
    const w = t.waypoints[+el.dataset.wpt!];
    map.flyTo({ center: [w.lon, w.lat], zoom: Math.max(map.getZoom(), 14) });
  }));
}

async function importFiles(list: FileList | File[]) {
  let added = 0;
  let last: Track | null = null;
  for (const f of Array.from(list)) {
    try {
      const t = await importFile(f, tracks.length);
      if (t.segments.some((sg) => sg.some((p) => p[2] == null)) && (await fillElevation(t.segments)))
        t.stats = computeStats(t.segments);
      await put('tracks', t);
      tracks.unshift(t);
      added++;
      last = t;
    } catch (err: any) {
      toast(`${f.name}: ${err.message || err}`, 5000);
    }
  }
  mv.setTracks(tracks);
  if (added === 1 && last) openTrack(last.id);
  else if (added) { toast(`Imported ${added} files`); showSheet('tracks'); }
}

$<HTMLInputElement>('#file-tracks').onchange = (e) => {
  const input = e.target as HTMLInputElement;
  if (input.files?.length) importFiles(input.files);
  input.value = '';
};
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  const fl = e.dataTransfer?.files;
  if (!fl?.length) return;
  const pm = Array.from(fl).find((f) => f.name.toLowerCase().endsWith('.pmtiles'));
  if (pm) {
    const dt = new DataTransfer();
    dt.items.add(pm);
    const inp = $<HTMLInputElement>('#file-map');
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change'));
  }
  const rest = Array.from(fl).filter((f) => !f.name.toLowerCase().endsWith('.pmtiles'));
  if (rest.length) importFiles(rest);
});

// Tap a track or waypoint on the map
map.on('click', (e) => {
  const feats = map.queryRenderedFeatures(
    [[e.point.x - 8, e.point.y - 8], [e.point.x + 8, e.point.y + 8]],
    { layers: ['waypoints', 'tracks'] },
  );
  const f = feats[0];
  if (!f) return;
  if (f.layer.id === 'waypoints') {
    const p = f.properties as any;
    new maplibregl.Popup({ offset: 10 })
      .setLngLat((f.geometry as GeoJSON.Point).coordinates as [number, number])
      .setHTML(`<b>${esc(p.name)}</b>${p.desc ? `<br>${esc(p.desc)}` : ''}${p.ele != null && p.ele !== 'null' ? `<br>${fmtEle(+p.ele, units())}` : ''}`)
      .addTo(map);
  } else {
    openTrack((f.properties as any).id, false);
  }
});

// ---------- Recording ----------
const rec = new Recorder();
let recTimer: any;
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
  $('#rec-ele').textContent = fmtEle(rec.lastFix?.coords.altitude ?? null, units());
  $('#rec-toggle').textContent = rec.state === 'recording' ? 'Pause' : rec.state === 'paused' ? 'Resume' : 'Start';
  $('#rec-stop').hidden = rec.state === 'idle';
  $('#rec-discard').hidden = rec.state === 'idle';
  $('#btn-record').classList.toggle('recording', rec.state === 'recording');
  const acc = rec.lastFix?.coords.accuracy;
  $('#rec-msg').textContent =
    rec.state === 'recording'
      ? acc ? `GPS accuracy ±${Math.round(acc)} m${acc > 50 ? ' (waiting for a better fix)' : ''}` : 'Waiting for GPS…'
      : rec.state === 'paused' ? 'Paused' : 'Keep this app open while recording. The screen stays on.';
}
rec.onUpdate = () => { updateRecPanel(); updateRecordingLine(); };
rec.onError = (m) => ($('#rec-msg').textContent = m);
recTimer = setInterval(() => rec.state === 'recording' && updateRecPanel(), 1000);
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && rec.reacquireWake());

$('#btn-record').onclick = () => {
  $('#recpanel').hidden = !$('#recpanel').hidden;
  updateRecPanel();
};
$('#rec-hide').onclick = () => ($('#recpanel').hidden = true);
$('#rec-toggle').onclick = () => {
  if (rec.state === 'recording') rec.pause();
  else {
    rec.start();
    geolocate.trigger();
  }
};
$('#rec-stop').onclick = async () => {
  const name = prompt('Name this track', `Track ${new Date(rec.startedAt || Date.now()).toLocaleString()}`);
  if (name === null) return;
  const segs = await rec.stop();
  if (!segs.length) return toast('Nothing recorded (no GPS points)');
  await fillElevation(segs);
  const t: Track = {
    id: uid(), name: name.trim() || 'Track', source: 'recorded', segments: segs, waypoints: [],
    color: pickColor(tracks.length), visible: true, createdAt: Date.now(), stats: computeStats(segs),
  };
  await put('tracks', t);
  tracks.unshift(t);
  mv.setTracks(tracks);
  $('#recpanel').hidden = true;
  openTrack(t.id);
};
$('#rec-discard').onclick = async () => {
  if (confirm('Discard this recording?')) await rec.discard();
};
if (await rec.restore()) {
  $('#recpanel').hidden = false;
  toast('An unfinished recording was restored. Tap Resume to continue.', 5000);
}

// ---------- Settings ----------
function settingsHtml() {
  return `
  <div class="group"><h3>Units</h3>
    <label class="row"><input type="radio" name="units" value="metric" ${layers.units === 'metric' ? 'checked' : ''}><div class="grow title">Metric (m, km)</div></label>
    <label class="row"><input type="radio" name="units" value="imperial" ${layers.units === 'imperial' ? 'checked' : ''}><div class="grow title">Imperial (ft, mi)</div></label>
  </div>
  <div class="group"><h3>Custom base map</h3>
    <div class="field">XYZ tile URL with {z}/{x}/{y}, e.g. a provider you have a key for
      <input id="set-custom" placeholder="https://…/{z}/{x}/{y}.png" value="${esc(customBasemap)}"></div>
  </div>
  <div class="group"><h3>Elevation data</h3>
    <div class="field">Terrarium-encoded elevation tiles (slope, aspect, hillshade, contours and 3D all use these)
      <input id="set-dem" value="${esc(demUrl)}"></div>
  </div>
  <div class="btns"><button class="btn primary" id="set-save">Save & reload</button></div>
  <div class="group"><h3>Storage</h3>
    <div class="btns"><button class="btn" id="set-clear">Clear browsing tile cache</button></div>
    <div class="note">Removes tiles kept from casual browsing. Offline areas you downloaded are kept.</div>
  </div>
  <div class="group"><h3>About</h3>
    <div class="note">Couloir works with no signal. Maps you have downloaded, your tracks and files, GPS, and all terrain analysis run on the device.
    Slope angle is computed from ~10–30 m elevation data and can miss small, steep features such as cliff bands, rollovers and gully walls. It does not assess avalanche hazard: check your local avalanche forecast and use your own judgement.<br><br>
    Data: © OpenStreetMap contributors, OpenTopoMap (CC-BY-SA), USGS, OpenSnowMap, Mapzen/AWS Terrain Tiles (SRTM, NED, ETOPO1, EU-DEM and others).</div>
  </div>`;
}
function bindSettings() {
  $('#set-save').onclick = async () => {
    const u = (document.querySelector('input[name=units]:checked') as HTMLInputElement).value as LayerState['units'];
    layers.units = u;
    const custom = $<HTMLInputElement>('#set-custom').value.trim();
    const dem = $<HTMLInputElement>('#set-dem').value.trim() || DEFAULT_DEM_URL;
    if (custom && !/\{z\}.*\{x\}.*\{y\}|\{z\}.*\{y\}.*\{x\}/.test(custom)) return toast('Tile URL must contain {z}, {x} and {y}');
    await kv.set('customBasemap', custom);
    await kv.set('demUrl', dem);
    if (custom && layers.basemap !== 'custom' && custom !== customBasemap) layers.basemap = 'custom';
    if (!custom && layers.basemap === 'custom') layers.basemap = DEFAULT_LAYERS.basemap;
    await saveLayers();
    location.reload();
  };
  $('#set-clear').onclick = async () => {
    await clearBrowseCache();
    toast('Browsing cache cleared');
  };
}

// ---------- helpers ----------
// Fill in missing elevations (no GPS altitude, or a file without <ele>) from the
// on-device terrain data, so gain/loss and the profile still work offline.
async function fillElevation(segs: Track['segments']): Promise<boolean> {
  let changed = false;
  for (const seg of segs)
    for (const p of seg)
      if (p[2] == null) {
        const s = await sampleTerrain(p[0], p[1], 14).catch(() => null);
        if (s) { p[2] = Math.round(s.elevation * 10) / 10; changed = true; }
      }
  return changed;
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function safeName(s: string) {
  return s.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'track';
}
function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let t: any;
  return (...a: A) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}
function throttle<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let last = 0, t: any;
  return (...a: A) => {
    const now = Date.now();
    clearTimeout(t);
    if (now - last >= ms) { last = now; fn(...a); } else t = setTimeout(() => { last = Date.now(); fn(...a); }, ms);
  };
}

// Re-estimate the download size as the map moves while the Offline sheet is open.
map.on('moveend', debounce(() => openSheet === 'offline' && !dl && render(), 300));

// ---------- service worker (offline app + tile cache) ----------
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW registration failed', e));
}
navigator.storage?.persist?.();
void recTimer;
(window as any).couloir = { map, mv, sampleTerrain };
