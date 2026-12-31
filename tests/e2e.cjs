// End-to-end check of Couloir in a real browser (Chromium via Playwright),
// including a fully offline restart: web server stopped and no internet.
//
//   npm run build && npm run test:e2e
//
// Needs the `playwright` package (npm i -D playwright && npx playwright install chromium).
// Screenshots go to tests/out/.
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out');
const FIX = path.join(__dirname, 'fixtures');
const PORT = 4174;
const URL = `http://localhost:${PORT}/`;
const PROFILE = path.join(OUT, 'profile');
const proxy = process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' } : undefined;
// Maroon Bells, Colorado: steep terrain for slope checks.
const AREA = { center: [-106.955, 39.08], zoom: 13 };

// ---- simulated routing services (the real ones aren't needed for the test) ----
// An L-shaped trail (west→east, then south→north) plus a diagonal shortcut that
// is private, so the offline router must follow the L.
const L_START = [-106.972, 39.07], L_CORNER = [-106.955, 39.07], L_END = [-106.955, 39.085];
function overpassFixture() {
  let id = 5000;
  const line = (a, b, n) => Array.from({ length: n + 1 }, (_, k) => [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  const way = (pts, tags) => ({ type: 'way', id: id++, nodes: pts.map(() => id++), geometry: pts.map(([lon, lat]) => ({ lat, lon })), tags });
  const w1 = way(line(L_START, L_CORNER, 30), { highway: 'path' });
  const w2 = way(line(L_CORNER, L_END, 30), { highway: 'path' });
  w2.nodes[0] = w1.nodes[w1.nodes.length - 1]; // joined at the corner
  const shortcut = way(line(L_START, L_END, 20), { highway: 'track', access: 'private' });
  return { elements: [w1, w2, shortcut] };
}
// BRouter stand-in: a route that bends north via the midpoint.
function brouterFixture(url) {
  const ll = new globalThis.URL(url).searchParams.get('lonlats').split('|').map((s) => s.split(',').map(Number));
  const [a, b] = ll;
  const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + 0.003];
  return { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[...a, 3000], [...mid, 3100], [...b, 3050]] } }] };
}
const wxFixture = require('./fixtures/weather.cjs');
const routing = { brouter: 0, overpass: 0, weather: [] };
async function mockRouting(ctx) {
  await ctx.route('https://brouter.de/**', (r) => { routing.brouter++; r.fulfill({ json: brouterFixture(r.request().url()), headers: { 'access-control-allow-origin': '*' } }); });
  await ctx.route('https://api.open-meteo.com/**', (r) => { routing.weather.push(r.request().url()); r.fulfill({ json: wxFixture(r.request().url()), headers: { 'access-control-allow-origin': '*' } }); });
  await ctx.route(/overpass/, (r) => { routing.overpass++; r.fulfill({ json: overpassFixture(), headers: { 'access-control-allow-origin': '*' } }); });
}
const straightM = (a, b) => { const R = 6371008.8, t = Math.PI / 180; const s = Math.sin(((b[1] - a[1]) * t) / 2) ** 2 + Math.cos(a[1] * t) * Math.cos(b[1] * t) * Math.sin(((b[0] - a[0]) * t) / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(s)); };

let failures = 0;
const results = [];
function check(name, ok, detail = '') {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
  console.log(results[results.length - 1]);
}

function serve() {
  const p = spawn(process.execPath, [path.join(ROOT, 'node_modules/vite/bin/vite.js'), 'preview', '--port', String(PORT), '--strictPort'], { cwd: ROOT, stdio: 'ignore' });
  return new Promise((resolve) => {
    const t0 = Date.now();
    const poll = () => fetch(URL).then(() => resolve(p)).catch(() => (Date.now() - t0 > 15000 ? resolve(p) : setTimeout(poll, 200)));
    poll();
  });
}

const text = (p, sel) => p.textContent(sel).then((t) => (t || '').replace(/\s+/g, ' ').trim());
const tracksInDb = (p) => p.evaluate(() => new Promise((r) => {
  const q = indexedDB.open('couloir');
  q.onsuccess = () => { const g = q.result.transaction('tracks').objectStore('tracks').getAll(); g.onsuccess = () => r(g.result); };
}));
async function answerModal(p, value) {
  await p.waitForSelector('.modal-wrap.show .modal-input');
  if (value != null) await p.fill('.modal-input', value);
  await p.click('.modal-wrap.show .btn.primary');
  await p.waitForSelector('.modal-wrap', { state: 'detached' });
}

(async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  let server = await serve();
  const errors = [];

  // ---------------- online session ----------------
  let ctx = await chromium.launchPersistentContext(PROFILE, {
    viewport: { width: 400, height: 820 }, deviceScaleFactor: 2, proxy,
    permissions: ['geolocation'], geolocation: { latitude: 39.075, longitude: -106.965, accuracy: 6 },
  });
  await mockRouting(ctx);
  let p = ctx.pages()[0];
  p.on('pageerror', (e) => errors.push('pageerror: ' + e.message + ' @ ' + (e.stack || '').split('\n').slice(1, 4).join(' | ')));
  p.on('console', (m) => m.type() === 'error' && !/Failed to load resource|ERR_|status of 40/.test(m.text()) && errors.push(m.text()));

  await p.goto(URL);
  await p.waitForSelector('.modal.welcome');
  check('first run shows welcome', true);
  await p.screenshot({ path: path.join(OUT, '01-welcome.png') });
  await p.click('#welcome-go');
  // the "welcome seen" flag is saved asynchronously: wait for it before reloading
  await p.waitForFunction(() => new Promise((r) => {
    const q = indexedDB.open('couloir');
    q.onsuccess = () => { const g = q.result.transaction('kv').objectStore('kv').get('welcomed'); g.onsuccess = () => r(g.result === true); };
  }));
  await p.evaluate(() => navigator.serviceWorker.ready);
  await p.reload();
  await p.waitForFunction(() => window.couloir);
  check('service worker controls the page', await p.evaluate(() => !!navigator.serviceWorker.controller));
  check('welcome not shown again', !(await p.$('.modal.welcome')));

  await p.evaluate((a) => window.couloir.map.jumpTo(a), AREA);
  await p.waitForFunction(() => document.querySelector('#r-coord').textContent.includes('39.08000') && /\d m|\d ft/.test(document.querySelector('#r-ele').textContent), null, { timeout: 20000 });
  check('crosshair readout shows elevation + slope', /°/.test(await text(p, '#readout')), await text(p, '#readout'));

  // Weather for the spot under the crosshair, at its elevation (simulated weather service)
  await p.click('#readout');
  await p.waitForSelector('.wx-table .wx-row:not(.wx-head)', { timeout: 10000 }).catch(() => {});
  const wxEle = routing.weather[0] ? +new globalThis.URL(routing.weather[0]).searchParams.get('elevation') : 0;
  check('weather: forecast for the crosshair at its elevation', wxEle > 3000 && (await p.$$('.wx-day')).length === 7 && /0° level/.test(await text(p, '.wx-summary')), `asked for ${wxEle} m · ${await text(p, '.wx-summary')}`);
  check('weather: avalanche bulletin link for the area', /avalanche\.org/.test(await p.$eval('a.linkrow', (a) => a.href).catch(() => '')));
  await p.click('#sheet-close');
  await p.waitForSelector('#sheet:not(.open)');

  await p.click('#fab-slope');
  check('slope button turns layer on', await p.evaluate(() => window.couloir.map.getLayoutProperty('slope', 'visibility') === 'visible'));
  await p.waitForTimeout(4000);
  await p.screenshot({ path: path.join(OUT, '02-slope.png') });

  // Slope tiles should be continuous across tile edges: compare slope just either side of a z14 tile boundary.
  const seam = await p.evaluate(async () => {
    const z = 14, n = 2 ** z, x = Math.floor(((-106.955 + 180) / 360) * n) + 1;
    const lonEdge = (x / n) * 360 - 180, px = 360 / n / 256;
    const out = [];
    for (let k = 0; k < 12; k++) {
      const lat = 39.07 + k * 0.002;
      const l = await window.couloir.sampleTerrain(lonEdge - px * 0.5, lat, z);
      const r = await window.couloir.sampleTerrain(lonEdge + px * 0.5, lat, z);
      const l2 = await window.couloir.sampleTerrain(lonEdge - px * 1.5, lat, z);
      out.push([Math.abs(l.slope - r.slope), Math.abs(l2.slope - l.slope)]);
    }
    const across = out.reduce((s, d) => s + d[0], 0) / out.length;
    const inside = out.reduce((s, d) => s + d[1], 0) / out.length;
    return { across, inside };
  });
  check('slope continuous across tile edges', seam.across < Math.max(3, seam.inside * 3), `edge Δ ${seam.across.toFixed(2)}° vs interior Δ ${seam.inside.toFixed(2)}°`);

  // Layers sheet
  await p.click('[data-sheet=layers]');
  await p.waitForSelector('#sheet.open');
  await p.waitForTimeout(400);
  await p.screenshot({ path: path.join(OUT, '03-layers.png') });
  await p.click('label.toggle:has(input[data-key=winter])');
  await p.click('label.toggle:has(input[data-key=contours])');
  check('winter + contours on', await p.evaluate(() => {
    const m = window.couloir.map;
    return m.getLayoutProperty('contour-lines', 'visibility') === 'visible' && m.getLayoutProperty('pistes', 'visibility') === 'visible';
  }));
  await p.click('#sheet-close');
  await p.waitForSelector('#sheet:not(.open)');
  await p.waitForTimeout(2500);
  await p.screenshot({ path: path.join(OUT, '04-winter.png') });

  // Import tracks
  await p.setInputFiles('#file-tracks', [path.join(FIX, 'hike.gpx'), path.join(FIX, 'tour.fit'), path.join(FIX, 'no-elevation.gpx')]);
  await p.waitForFunction(() => document.querySelectorAll('.track-row').length === 3, null, { timeout: 15000 });
  const list = await text(p, '#sheet-body');
  check('GPX + FIT imported', /Test Ridge Hike/.test(list) && /Alpine skiing/.test(list), '3 files');
  let db = await tracksInDb(p);
  const noEle = db.find((t) => /no elevation/.test(t.name));
  check('missing elevations filled from terrain', noEle && noEle.segments[0].every((pt) => pt[2] != null) && noEle.stats.gain > 50, `gain ${Math.round(noEle?.stats.gain)} m`);
  check('original files stored', db.filter((t) => t.file).length === 3);
  const arrows = await p.waitForFunction(() => window.couloir.map.listImages().some((i) => i.startsWith('arrow-')), null, { timeout: 8000 }).then(() => true).catch(() => false);
  check('direction arrows drawn on tracks', arrows && (await p.evaluate(() => window.couloir.map.getLayer('track-arrows')?.type === 'symbol')));

  await p.click('.track-row:has-text("Alpine skiing") .grow');
  await p.waitForFunction(() => /\d+°/.test(document.querySelector('#t-steep')?.textContent || ''), null, { timeout: 15000 });
  check('track detail: steepest terrain computed', true, await text(p, '#t-steep'));
  await p.hover('#profile', { position: { x: 200, y: 70 } });
  await p.waitForTimeout(500);
  await p.screenshot({ path: path.join(OUT, '05-track.png') });
  const fullH = await p.$eval('#sheet', (e) => e.offsetHeight);
  await p.click('.sheet-grip');
  await p.waitForTimeout(500);
  const peekH = await p.$eval('#sheet', (e) => e.offsetHeight);
  check('track sheet shrinks to profile-only', (await p.$eval('#sheet', (e) => e.classList.contains('peek'))) && peekH < fullH * 0.65 && (await p.isVisible('#profile')), `${fullH}px → ${peekH}px`);
  await p.screenshot({ path: path.join(OUT, '05b-track-profile-only.png') });
  await p.click('.sheet-grip');
  await p.waitForTimeout(400);
  const [gpxDl] = await Promise.all([p.waitForEvent('download'), p.click('#t-gpx')]);
  const gpx = fs.readFileSync(await gpxDl.path(), 'utf8');
  check('GPX export', /<trkpt/.test(gpx) && /<ele>/.test(gpx), `${(gpx.match(/<trkpt/g) || []).length} points`);
  const [origDl] = await Promise.all([p.waitForEvent('download'), p.click('#t-orig')]);
  check('original FIT download is byte-identical', Buffer.compare(fs.readFileSync(await origDl.path()), fs.readFileSync(path.join(FIX, 'tour.fit'))) === 0);
  // Weather for the track: start and high point side by side
  await p.click('#t-wx');
  await p.waitForSelector('.wx-row2:not(.wx-head)', { timeout: 10000 }).catch(() => {});
  check('weather: track forecast (start vs high point, 0° level vs route)', /Start/.test(await text(p, '.wx-row2.wx-head')) && /High point/.test(await text(p, '.wx-row2.wx-head')) && /0° level/.test(await text(p, '.wx-fzline')), await text(p, '.wx-fzline'));
  await p.click('#sheet-back');
  await p.waitForSelector('#t-rename');
  // Notes on a track
  await p.click('#t-notes');
  await p.waitForSelector('.modal-wrap.show textarea');
  await p.fill('.modal-wrap.show textarea', 'Skimo route, easy.\nExposed traverse near the top.');
  await p.click('.modal-wrap.show .btn.primary');
  await p.waitForFunction(() => document.querySelector('#t-notes')?.textContent.trim() === '📝Notes' || /Notes$/.test(document.querySelector('#t-notes')?.textContent.trim() || ''));
  await p.click('#t-notes');
  await p.waitForSelector('.modal-wrap.show textarea');
  const noteBack = await p.inputValue('.modal-wrap.show textarea');
  await p.click('.modal-wrap.show [data-x]');
  await p.waitForSelector('.modal-wrap', { state: 'detached' });
  check('notes can be added to a track and read back', /Skimo route, easy/.test(noteBack) && /Exposed traverse/.test(noteBack) && !(await p.$eval('#t-notes', (e) => e.classList.contains('unset'))));
  await p.click('#t-rename');
  await answerModal(p, 'Spring tour');
  check('rename via dialog', (await text(p, '#sheet-title')) === 'Spring tour');

  // Library: activity detected on import, changed by hand, folder created and used, filter + search
  check('activity detected from the FIT file', /Ski touring/.test(await text(p, '#t-activity')), await text(p, '#t-activity'));
  await p.click('#t-activity');
  await p.click('.modal-wrap.show .pick:has-text("Mountaineering")');
  await p.waitForFunction(() => /Mountaineering/.test(document.querySelector('#t-activity')?.textContent || ''));
  await p.click('#t-folder');
  await p.click('.modal-wrap.show .pick:has-text("New folder")');
  await answerModal(p, 'Serra de Gredos');
  await p.waitForFunction(() => /Serra de Gredos/.test(document.querySelector('#t-folder')?.textContent || ''));
  await p.click('#sheet-back');
  await p.waitForSelector('.folder-row');
  check('folder appears in the track list', /Serra de Gredos.*1 track/.test(await text(p, '.folder-row')), await text(p, '.folder-row'));
  await p.click('.fchip:has-text("Mountaineering")');
  check('activity filter narrows the list', (await p.$$('.folder-row')).length === 1 && (await p.$$('#sheet-body > .group .track-row')).length === 0);
  await p.click('.fchip:has-text("All")');
  await p.click('[data-openfolder="Serra de Gredos"]');
  check('folder view lists its tracks', (await text(p, '#sheet-title')) === 'Serra de Gredos' && /Spring tour/.test(await text(p, '#sheet-body')));
  await p.click('#sheet-back');
  await p.fill('#lib-q', 'ridge');
  await p.waitForFunction(() => document.querySelectorAll('#sheet-body .track-row').length === 1);
  check('search finds tracks by name', /Test Ridge Hike/.test(await text(p, '#sheet-body .track-row')));
  await p.fill('#lib-q', '');
  await p.waitForFunction(() => document.querySelectorAll('#sheet-body .folder-row').length === 1);
  await p.click('.folder-row .grow');
  await p.click('.track-row:has-text("Spring tour") .grow');
  await p.click('#sheet-close');

  // Waypoint + navigation
  await p.evaluate(() => window.couloir.map.jumpTo({ center: [-106.9601, 39.0812], zoom: 14 }));
  await p.click('#fab-pin');
  await answerModal(p, 'Couloir top');
  db = await tracksInDb(p);
  const pins = db.find((t) => t.id === 'pins');
  check('drop waypoint at crosshair', pins?.waypoints?.[0]?.name === 'Couloir top' && pins.waypoints[0].ele > 3000, `${Math.round(pins?.waypoints?.[0]?.ele)} m`);
  await p.waitForTimeout(500);
  const c = await p.evaluate(() => { const m = window.couloir.map; const pt = m.project(m.getCenter()); return [pt.x, pt.y]; });
  await p.mouse.click(c[0], c[1]);
  await p.waitForSelector('.pop [data-a=nav]');
  check('tap waypoint shows popup', /Couloir top/.test(await text(p, '.pop')));
  await p.click('.pop [data-a=nav]');
  await p.waitForFunction(() => /\d/.test(document.querySelector('#nav-detail').textContent), null, { timeout: 10000 });
  check('navigate: distance + bearing shown', /(m|km|ft|mi) · \d+° [NSEW]/.test(await text(p, '#nav-detail')), await text(p, '#nav-detail'));
  // compass beam on the location dot (simulated sensor: phone flat, pointing east)
  await p.waitForSelector('.maplibregl-user-location-dot', { timeout: 10000 }).catch(() => {});
  await p.evaluate(() => window.dispatchEvent(new DeviceOrientationEvent('deviceorientationabsolute', { alpha: 270, beta: 0, gamma: 0, absolute: true })));
  const beam = await p.waitForFunction(() => /rotate\(90(\.0+)?deg\)/.test(document.querySelector('.heading-cone')?.style.transform || ''), null, { timeout: 5000 }).then(() => true).catch(() => false);
  check('compass beam on the location dot points where the phone points', beam);
  await p.screenshot({ path: path.join(OUT, '06-navigate.png') });
  await p.click('#nav-stop');
  check('stop navigation', await p.isHidden('#navbar'));

  // Route planner
  await p.evaluate(() => window.couloir.map.jumpTo({ center: [-106.962, 39.078], zoom: 14 }));
  await p.click('#fab-plan');
  for (const [x, y] of [[120, 560], [190, 430], [260, 330], [300, 240]]) { await p.mouse.click(x, y); await p.waitForTimeout(150); }
  await p.waitForFunction(() => !window.couloir.planner.busy && window.couloir.planner.result, null, { timeout: 15000 });
  const plan = await text(p, '#planpanel');
  check('plan route: distance, gain, steepest', /\d/.test(await text(p, '#pl-dist')) && /°/.test(await text(p, '#pl-slope')), plan);
  check('online: legs follow trails via BRouter', routing.brouter >= 3 && /BRouter/.test(await text(p, '#pl-src')) && (await p.evaluate(() => window.couloir.planner.legs.every((l) => l.source === 'brouter'))), await text(p, '#pl-src'));
  await p.click('#pl-trails');
  await p.waitForFunction(() => !window.couloir.planner.busy);
  check('"Follow trails" off draws straight legs', await p.evaluate(() => window.couloir.planner.legs.every((l) => l.source === 'line' && l.coords.length === 2)));
  await p.click('#pl-trails');
  await p.waitForFunction(() => !window.couloir.planner.busy && !window.couloir.planner.routing && window.couloir.planner.legs.every((l) => l.source === 'brouter'), null, { timeout: 10000 });
  await p.screenshot({ path: path.join(OUT, '07-plan.png') });
  await p.click('#pl-undo');
  await p.waitForFunction(() => window.couloir.planner.pts.length === 3);
  check('plan undo', true);
  await p.waitForFunction(() => !window.couloir.planner.busy);
  await p.click('#pl-save');
  await answerModal(p, 'Planned line');
  db = await tracksInDb(p);
  const planned = db.find((t) => t.source === 'planned');
  check('planned route saved as track', planned && planned.stats.distance > 100 && planned.segments[0].every((pt) => pt[2] != null), `${Math.round(planned?.stats.distance)} m`);
  await p.click('#sheet-close');

  // Record
  await p.click('#btn-record');
  await p.click('#rec-toggle');
  for (let i = 1; i <= 10; i++) {
    await ctx.setGeolocation({ latitude: 39.07 + i * 0.0006, longitude: -106.97 + i * 0.0005, accuracy: 5 });
    await p.waitForTimeout(350);
  }
  await p.waitForTimeout(1200);
  await p.screenshot({ path: path.join(OUT, '08-record.png') });
  await p.click('#rec-stop');
  await answerModal(p, 'Test skin');
  db = await tracksInDb(p);
  const recd = db.find((t) => t.source === 'recorded');
  check('recording saved with elevation', recd && recd.segments[0].length >= 8 && recd.stats.gain > 0, `${recd?.segments[0].length} pts, +${Math.round(recd?.stats.gain)} m`);
  await p.click('#sheet-close');

  // Offline area (terrain + base map attempt)
  await p.evaluate((a) => window.couloir.map.jumpTo({ ...a, zoom: 13.3 }), AREA);
  await p.click('[data-sheet=offline]');
  await p.click('#off-zoom [data-z="14"]');
  await p.screenshot({ path: path.join(OUT, '09-offline-sheet.png') });
  await p.click('#off-go');
  await p.waitForFunction(() => document.querySelector('#toast.show')?.textContent.match(/ready offline|Couldn|incomplete/), null, { timeout: 180000 });
  const dlMsg = await text(p, '#toast');
  check('offline download finishes and reports honestly', /ready offline|Couldn’t reach/.test(dlMsg), dlMsg);
  const terrainTiles = await p.evaluate(async () => (await (await caches.open('tiles-offline')).keys()).filter((r) => r.url.includes('terrarium')).length);
  check('terrain tiles stored offline', terrainTiles > 50, `${terrainTiles} tiles`);
  const trailInfo = await p.evaluate(() => new Promise((r) => {
    const q = indexedDB.open('couloir');
    q.onsuccess = () => { const g = q.result.transaction('trails').objectStore('trails').getAll(); g.onsuccess = () => r(g.result.map((t) => t.ways.length)); };
  }));
  check('trail network saved with the offline area', routing.overpass === 1 && trailInfo.length === 1 && trailInfo[0] === 2, `${trailInfo} usable ways (private shortcut excluded)`);
  await p.waitForSelector('#toast.show', { state: 'detached' }).catch(() => {});

  // Zoomed out to the whole world: the Offline tab must stay responsive (it used to freeze).
  await p.evaluate(() => window.couloir.map.jumpTo({ center: [0, 30], zoom: 1.2 }));
  await p.waitForTimeout(400);
  const t0 = Date.now();
  await p.evaluate(() => { const ms = Date.now(); return new Promise((r) => requestAnimationFrame(() => r(Date.now() - ms))); });
  const offBtn = '#toolbar [data-sheet=offline]';
  if (!(await p.$eval('#sheet', (e) => e.classList.contains('open')))) await p.click(offBtn);
  await p.waitForSelector('#sheet-body .estimate', { timeout: 5000 });
  const worldMs = Date.now() - t0;
  check('zoomed-out Offline tab stays responsive', worldMs < 3000 && /Too big/.test(await text(p, '#sheet-body')) && (await p.isDisabled('#off-go')), `${worldMs} ms · ${(await text(p, '.estimate'))}`);

  // A Pyrenees area: terrain is saved only up to zoom 12 (the 30 m source data's own resolution).
  await p.evaluate(() => window.couloir.map.jumpTo({ center: [-0.432, 42.812], zoom: 13.5 }));
  await p.waitForTimeout(800);
  await p.click('#off-zoom [data-z="15"]');
  await p.uncheck('#off-base').catch(() => {});
  check('Pyrenees: terrain capped at zoom 12', /zoom 12/.test(await text(p, '#sheet-body')), (await text(p, '.estimate')));
  await p.click('#off-go');
  await p.waitForFunction(() => document.querySelector('#toast.show')?.textContent.match(/ready offline|Couldn|incomplete|trails/), null, { timeout: 120000 });
  const pyr = await p.evaluate(() => new Promise((r) => {
    const q = indexedDB.open('couloir');
    q.onsuccess = () => { const g = q.result.transaction('regions').objectStore('regions').getAll(); g.onsuccess = () => {
      const reg = g.result.find((x) => x.bbox[0] > -10 && x.bbox[0] < 5); // the Pyrenees one
      if (!reg) return r({ maxZ: -1, n: 0, complete: false });
      r({ maxZ: Math.max(...reg.urls.filter((u) => u.includes('terrarium')).map((u) => +u.split('/terrarium/')[1].split('/')[0])), n: reg.urls.length, complete: reg.complete });
    }; };
  }));
  check('Pyrenees area downloaded with terrain to z12', pyr.maxZ === 12 && pyr.complete, `${pyr.n} tiles, terrain max z${pyr.maxZ}`);
  await p.click('#sheet-close');

  const tracksBefore = (await tracksInDb(p)).length;
  await ctx.close();
  server.kill();

  // ---------------- offline session: no server, no internet ----------------
  ctx = await chromium.launchPersistentContext(PROFILE, {
    viewport: { width: 400, height: 820 }, deviceScaleFactor: 2,
    proxy: { server: 'http://127.0.0.1:9' }, // nothing listens here: every request fails
  });
  p = ctx.pages()[0];
  p.on('pageerror', (e) => errors.push('offline pageerror: ' + e.message));
  await p.goto(URL);
  const booted = await p.waitForFunction(() => window.couloir, null, { timeout: 20000 }).then(() => true).catch(() => false);
  check('OFFLINE: app starts with no server/internet', booted);
  if (booted) {
    await p.evaluate((a) => window.couloir.map.jumpTo({ center: [-106.958, 39.078], zoom: 13.6 }), AREA);
    await p.waitForFunction(() => /\d m|\d ft/.test(document.querySelector('#r-ele').textContent), null, { timeout: 20000 }).catch(() => {});
    check('OFFLINE: elevation/slope readout', /°/.test(await text(p, '#readout')), await text(p, '#readout'));
    check('OFFLINE: tracks still there', (await tracksInDb(p)).length === tracksBefore, `${tracksBefore} tracks`);
    // The forecast looked at earlier is still readable with no signal
    await p.evaluate((a) => window.couloir.map.jumpTo(a), AREA);
    await p.waitForFunction(() => document.querySelector('#r-coord').textContent.includes('39.08000'), null, { timeout: 15000 }).catch(() => {});
    await p.click('#readout');
    const savedWx = await p.waitForSelector('.wx-table .wx-row:not(.wx-head)', { timeout: 10000 }).then(() => true).catch(() => false);
    check('OFFLINE: saved forecast still readable, with its age', savedWx && /Updated/.test(await text(p, '.wx-status')), savedWx ? await text(p, '.wx-status') : await text(p, '#sheet-body'));
    await p.click('#sheet-close');
    await p.evaluate(() => window.couloir.map.jumpTo({ center: [-106.958, 39.078], zoom: 13.6 }));

    await p.click('#fab-plan');
    for (const [x, y] of [[150, 500], [250, 300]]) { await p.mouse.click(x, y); await p.waitForTimeout(150); }
    await p.waitForFunction(() => !window.couloir.planner.busy && window.couloir.planner.result?.maxSlope != null, null, { timeout: 15000 }).catch(() => {});
    check('OFFLINE: route planning uses terrain', /°/.test(await text(p, '#pl-slope')), await text(p, '#planpanel'));
    await p.click('#pl-clear');
    // Plan from near the start of the L to near its end: must follow the trail around the corner.
    await p.evaluate(() => window.couloir.map.jumpTo({ center: [-106.9635, 39.0775], zoom: 13.6 }));
    await p.waitForTimeout(300);
    const near = (ll, dLon, dLat) => p.evaluate(([x, y]) => { const pt = window.couloir.map.project([x, y]); return [pt.x, pt.y]; }, [ll[0] + dLon, ll[1] + dLat]);
    for (const xy of [await near(L_START, 0.0004, 0.0006), await near(L_END, -0.0007, 0.0002)]) { await p.mouse.click(xy[0], xy[1]); await p.waitForTimeout(200); }
    await p.waitForFunction(() => !window.couloir.planner.busy && !window.couloir.planner.routing && window.couloir.planner.result, null, { timeout: 15000 }).catch(() => {});
    const off = await p.evaluate(() => ({ src: window.couloir.planner.legs.map((l) => l.source), dist: window.couloir.planner.result?.distance }));
    const direct = straightM(L_START, L_END);
    check('OFFLINE: route follows stored OSM trails around the corner', off.src[0] === 'osm' && off.dist > direct * 1.25 && /OpenStreetMap/.test(await text(p, '#pl-src')),
      `${Math.round(off.dist)} m along trails vs ${Math.round(direct)} m straight · ${await text(p, '#pl-src')}`);
    await p.screenshot({ path: path.join(OUT, '11-offline-trail-route.png') });
    await p.click('#pl-close');
    await p.click('.modal-wrap.show [data-ok]').catch(() => {});
    await p.waitForTimeout(3000);
    await p.screenshot({ path: path.join(OUT, '10-offline.png') });
    // Pyrenees at zoom 15 offline: terrain tiles are rebuilt on the phone from the stored z12/z13 ones.
    const up = await p.evaluate(async () => {
      const lon = -0.432, lat = 42.812, z = 15, n = 2 ** z;
      const x = Math.floor(((lon + 180) / 360) * n), r = (lat * Math.PI) / 180;
      const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
      const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
      // it may have been cached while browsing online; remove it so the tile must be rebuilt
      await (await caches.open('tiles-browse')).delete(url, { ignoreVary: true });
      const stored = !!(await caches.match(url, { ignoreVary: true }));
      const res = await fetch(url);
      const s15 = await window.couloir.sampleTerrain(lon, lat, 15);
      const s12 = await window.couloir.sampleTerrain(lon, lat, 12);
      return { status: res.status, stored, e15: s15?.elevation, e12: s12?.elevation, slope15: s15?.slope };
    });
    check('OFFLINE: zoom-15 terrain rebuilt from stored tiles', !up.stored && up.status === 200 && Math.abs(up.e15 - up.e12) < 30 && up.slope15 > 0,
      `z15 tile ${up.stored ? 'STILL STORED' : 'not stored'}, served ${up.status}; ${Math.round(up.e15)} m vs ${Math.round(up.e12)} m at z12, slope ${Math.round(up.slope15)}°`);
    await p.evaluate(() => window.couloir.map.jumpTo({ center: [-0.432, 42.812], zoom: 15 }));
    await p.waitForFunction(() => document.querySelector('#r-coord').textContent.includes('42.81200') && /\d m|\d ft/.test(document.querySelector('#r-ele').textContent), null, { timeout: 15000 }).catch(() => {});
    check('OFFLINE: Pyrenees readout at zoom 15', /°/.test(await text(p, '#readout')), await text(p, '#readout'));
    await p.waitForTimeout(2500);
    await p.screenshot({ path: path.join(OUT, '12-offline-pyrenees-z15.png') });

    await p.click('[data-sheet=tracks]');
    if (await p.$('#sheet-back:not([hidden])')) await p.click('#sheet-back'); // back to the top level
    await p.fill('#lib-q', 'Spring');
    await p.waitForSelector('.track-row:has-text("Spring tour")');
    await p.click('.track-row:has-text("Spring tour") .grow');
    const steep = await p.waitForFunction(() => /\d+°/.test(document.querySelector('#t-steep')?.textContent || ''), null, { timeout: 15000 }).then(() => true).catch(() => false);
    check('OFFLINE: FIT track profile with slope', steep);
  }
  await ctx.close();

  check('no JavaScript errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  fs.writeFileSync(path.join(OUT, 'results.txt'), results.join('\n') + '\n');
  console.log(`\n${results.length - failures}/${results.length} checks passed. Screenshots in tests/out/`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
