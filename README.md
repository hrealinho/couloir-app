# Couloir

Offline-first backcountry map for hiking, climbing and ski touring. It's an
installable web app (PWA) that runs on iPhone, Android and desktop. Once
installed, it works with no internet or cell signal.

## Features

- **Slope angle shading** (27–30°, 30–35°, 35–40°, 40–45°, 45–50°, 50°+),
  computed on the device from elevation tiles, so it works offline anywhere you
  have downloaded terrain.
- **Slope aspect** layer (N/NE/E/…), slopes over 20°.
- **Winter map**: snow-toned topo with blue hillshade, plus ski touring routes,
  nordic trails and pistes from OpenSnowMap.
- **Terrain**: hillshade, contour lines with labels, 3D terrain, and a live
  readout of elevation, slope angle and aspect at the crosshair.
- **Offline areas**: frame an area, choose the detail level and layers, then
  download. Downloads can be resumed and deleted.
- **Map files**: load raster `.pmtiles` files straight from the device, for
  large areas.
- **Tracks**: import GPX (tracks, routes, waypoints) and FIT (activities and
  courses). The original files are kept on the device. Each track has stats
  and an elevation profile, and can be exported as GPX.
- **GPS recording** with pause/resume. Points are saved as they arrive, so a
  crash doesn't lose the track. The screen is kept awake while recording.
  Missing elevations are filled in from terrain data.

## Develop

```sh
npm install
npm run dev       # http://localhost:5173 (service worker off in dev)
npm run build     # -> dist/
npm run preview   # serves dist/ with the service worker on
```

## Put it on your phone

Geolocation and service workers need **HTTPS**. Host `dist/` on any static host
(GitHub Pages, Netlify, Cloudflare Pages). The app uses relative paths, so a
sub-path works. Then open it on your phone:

- **iPhone**: Safari → Share → *Add to Home Screen*. Always launch it from the
  Home Screen icon: iOS storage for Home Screen apps is persistent; a plain
  Safari tab can have its data evicted.
- **Android**: Chrome → menu → *Install app*.

Open it once with a connection so it caches itself. Then download your areas
(Offline tab) before you leave signal.

## How offline works

| What | Where it lives |
|---|---|
| App code, fonts, icons | Service worker precache (`src/sw-template.js`) |
| Downloaded areas | Cache Storage `tiles-offline` (never trimmed) |
| Tiles seen while browsing | Cache Storage `tiles-browse` (capped at 6000) |
| Tracks, original GPX/FIT, map files, settings | IndexedDB `couloir` |

Every terrain layer (slope, aspect, hillshade, contours, 3D, elevation) comes
from one set of Terrarium elevation tiles (AWS Open Data). A downloaded area
only needs the terrain tiles once.

## Data sources and limits

- **OpenTopoMap** is run by volunteers. Download trip-sized areas, not whole
  mountain ranges. For heavy use, set a commercial XYZ URL you hold a key for
  in Settings, or make a PMTiles file.
- **USGS Topo / Imagery** cover the USA only and are public domain.
- **Terrain**: AWS Terrain Tiles, which are about 10 m in the USA and 30 m or
  coarser in many other places. Slope angle can miss small steep features such
  as cliff bands, rollovers and gully walls. **It is not an avalanche hazard
  assessment.**

## Known limits / next steps

- iOS stops GPS when a web app is in the background or the screen locks. For
  background recording, wrap the app with Capacitor and add a background
  geolocation plugin; the code is ready for that.
- Vector PMTiles basemaps aren't supported yet (raster only).
- No route planning or waypoint creation yet.
