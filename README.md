# Couloir

Offline-first backcountry map for hiking, climbing and ski touring. It's an
installable web app (PWA) that runs on iPhone, Android and desktop. Once
installed, it works with no internet or cell signal.

## Features

- **Slope angle shading** (27–30°, 30–35°, 35–40°, 40–45°, 45–50°, 50°+),
  computed on the device from elevation tiles, so it works offline anywhere
  you have downloaded terrain. A floating button turns it on or off in one tap.
- **Slope aspect** layer (N/NE/E/…) for slopes over 20°.
- **Winter map**: snow-toned topo with blue hillshade, plus ski touring routes,
  nordic trails and pistes from OpenSnowMap.
- **Terrain**: hillshade, labelled contour lines, 3D terrain, and a live
  readout of elevation, slope angle and aspect at the crosshair.
- **Route planner**: tap to add points and drag them to adjust. With
  **Follow trails** on, each leg follows paths: online it uses
  [BRouter](https://brouter.de) (OpenStreetMap, hiking profile). With no
  signal, it routes on the phone over the OpenStreetMap trail network saved
  with your offline areas. Where neither has a trail, the leg is drawn
  straight (dashed). Turn it off for off-trail lines such as skin tracks. It shows
  distance, gain/loss, the **steepest terrain the line crosses**, and how much
  of it is 30° or steeper. Save the route as a track (GPX export).
- **Waypoints**: drop one at the crosshair, then **navigate** to any waypoint
  with live distance, bearing and climb, plus a guide line on the map.
- **Offline areas**: frame an area, choose the detail level and layers
  (including **Trails**, the OSM path network for offline routing), then
  download, with an area and size estimate. Downloads can be resumed. If a map
  server can't be reached, you're told which one.
- **Map files**: load raster `.pmtiles` files straight from the device, for
  large areas.
- **Tracks**: import GPX (tracks, routes, waypoints) and FIT (activities and
  courses). The original files are kept byte-for-byte. Each track has stats
  and an elevation profile coloured by the slope of the terrain underneath,
  plus the steepest terrain on the track. Export or share as GPX, or share the
  original file.
- **Weather** (Open-Meteo): tap the elevation box for a 7-day, hourly
  forecast at the crosshair's real elevation, or open it from a waypoint.
  It shows temperature and wind chill, wind and gusts, rain or snowfall,
  freezing level, and sunrise/sunset. A track's **Weather** button compares
  its start and high point and says where the freezing level sits against
  the route. The last forecast for each place is saved and readable offline,
  with its age shown. Links to the official avalanche bulletin for the area.
- **Track library**: folders (e.g. "Serra de Gredos") with a show/hide switch
  for the whole folder; an activity per track (hiking, ski touring, climbing,
  mountaineering, trail running and more), detected from FIT files and GPX
  `<type>` or name where possible; filter by activity; search; and a Select
  mode to move, tag, show/hide or delete many tracks at once.
- **GPS recording** with pause/resume, saved as it goes (crash-safe), with the
  screen kept awake. Missing elevations are filled from terrain data.
- Light and dark themes, phone and desktop layouts.

## Develop

```sh
npm install
npm run dev       # http://localhost:5173 (service worker off in dev)
npm run build     # -> dist/
npm run preview   # serves dist/ with the service worker on
npm run test:e2e  # browser test incl. a fully offline restart (needs playwright)
```

`tests/e2e.cjs` runs 30 checks in Chromium. It covers import, export, waypoints,
navigation, route planning, recording and offline download. It then restarts the
browser with the web server stopped and no internet, and checks that the app,
terrain and tracks all still work. Screenshots go to `tests/out/`.

## Put it on your phone

Every push to `main` builds the app and publishes it to GitHub Pages
(`.github/workflows/deploy.yml`). The address is
**https://hrealinho.github.io/couloir-app/**

One-time setup: in the repo, go to **Settings → Pages → Build and deployment →
Source: GitHub Actions**. Then re-run the workflow from the **Actions** tab.
(GitHub Pages from a *private* repo needs a paid GitHub plan. On a free plan,
make the repo public; the published site contains no personal data, because
your tracks and maps never leave your phone.)

Then, with a connection:

- **iPhone**: open the address in **Safari** → Share button → **Add to Home
  Screen** → Add. Always launch Couloir from the Home Screen icon: its storage
  is protected there, while a plain Safari tab can have its data cleared.
- **Android**: open the address in **Chrome** → ⋮ menu → **Install app** (or
  *Add to Home screen*).

Open it once, allow location when asked, then download your areas in the
**Offline** tab before you lose signal.

## Android app (APK)

The same app is also packaged as a native Android app (Capacitor, `android/`).
The main difference from the web version is that **GPS recording keeps going
with the screen off**. It runs as a foreground service and shows a
"Couloir is recording" notification.

`.github/workflows/android.yml` builds it on every push to `main`. With signing
secrets set, it publishes a signed APK as a GitHub Release. The newest one is
always at:

**https://github.com/hrealinho/couloir-app/releases/latest/download/couloir.apk**

To install: open that link on the phone, then open the downloaded file. The
first time, Android asks you to allow installing apps from your browser.
**Opening files:** tap a GPX or FIT file in Files, Downloads, Drive or a mail
or chat app and choose **Couloir** in "Open with" (or use **Share → Couloir**).
The track is imported and shown.

**Updates:** from version 1.0.6, the app checks GitHub when it starts (with
signal). If there's a newer release, it offers to update: tap **Update**, then
**Install** on Android's confirmation screen. Android always shows that screen
for apps from outside the Play Store. The first time, Android also asks you to
allow Couloir to install apps. You can also use Settings → App → **Check for
updates**. Updates keep your data, as long as they're signed with the same key.

**Signing (one-time):** add two repository secrets in Settings → Secrets and
variables → Actions:
- `ANDROID_KEYSTORE_BASE64`: the keystore, base64-encoded
- `ANDROID_KEYSTORE_PASSWORD`: its password (also used as the key password;
  the key alias is `couloir`)

Keep a backup of the keystore and password. Without them, a future update can't
install over the existing app; you'd have to uninstall it, which deletes its
data.

Local build: `npm run build && npx cap sync android`, then open `android/` in
Android Studio. The Capacitor CLI needs Node 24.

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
- **Terrain**: AWS Terrain Tiles, which are about 10 m in the USA and 30 m or
  coarser in many other places. Slope angle can miss small steep features such
  as cliff bands, rollovers and gully walls. **It is not an avalanche hazard
  assessment.**

## Known limits / next steps

- iOS stops GPS when a web app is in the background or the screen locks. For
  background recording, wrap the app with Capacitor and add a background
  geolocation plugin; the code is ready for that.
- Vector PMTiles basemaps aren't supported yet (raster only).
- Slope accuracy depends on the elevation data. In some areas (for example
  parts of the Colorado Rockies) the free 10 m US data is "terraced". At high
  zoom that shows as slope stripes along the contours. You can point Settings at
  a better Terrarium-encoded elevation source if you have one.
