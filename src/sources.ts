// Catalog of map sources. Every URL here is a plain XYZ template so the
// service worker and the offline downloader can cache tiles by exact URL.

export interface RasterSourceDef {
  id: string;
  name: string;
  url: string;
  minzoom: number;
  maxzoom: number;
  tileSize: number;
  attribution: string;
  note?: string;
  // Where the source has tiles ([w, s, e, n] boxes). Outside these it returns
  // 404s, so the app warns instead of showing a blank map.
  coverage?: [number, number, number, number][];
}

export function covers(def: RasterSourceDef, lon: number, lat: number): boolean {
  return !def.coverage || def.coverage.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n);
}

export const BASEMAPS: RasterSourceDef[] = [
  {
    id: 'opentopo',
    name: 'OpenTopoMap (worldwide topo)',
    url: 'https://tile.opentopomap.org/{z}/{x}/{y}.png',
    minzoom: 0,
    maxzoom: 17,
    tileSize: 256,
    attribution: '© OpenStreetMap contributors, SRTM | © OpenTopoMap (CC-BY-SA)',
    note: 'Volunteer-run server: keep offline downloads small (a trip area, not a whole range).',
  },
];

// Terrain (elevation) tiles: AWS Open Data "Terrarium" encoding. Public and
// meant for bulk use. Every terrain-derived layer (slope angle, aspect,
// hillshade, contours, 3D, elevation readout) is computed on the device from
// these, so a downloaded region needs only one set of terrain tiles.
export const DEFAULT_DEM_URL =
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
export const DEM_MAXZOOM = 15;

// The zoom at which the elevation tiles hold all the detail the source data
// has. Most of the world (incl. Europe) is ~30 m data (SRTM / EU-DEM): zoom 12
// (~25–30 m pixels) is full resolution and higher zooms are only upsampled, so
// offline areas save terrain up to here and finer zooms are computed on the
// phone. The USA has ~10 m data (3DEP), so it keeps more.
const DEM_10M: [number, number, number, number][] = [
  [-125.5, 24, -66.5, 49.6], // contiguous USA
  [-170, 51, -129.5, 71.6], // Alaska
  [-161, 18.5, -154.5, 22.5], // Hawaii
];
export function demNativeZoom(lon: number, lat: number): number {
  return DEM_10M.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n) ? 14 : 12;
}

export const PISTES: RasterSourceDef = {
  id: 'pistes',
  name: 'Ski pistes & touring routes (OpenSnowMap)',
  url: 'https://tiles.opensnowmap.org/pistes/{z}/{x}/{y}.png',
  minzoom: 0,
  maxzoom: 18,
  tileSize: 256,
  attribution: '© OpenSnowMap.org, © OpenStreetMap contributors',
};

// Slope-angle classes for avalanche terrain. Degrees, [min, max), RGBA.
export const SLOPE_CLASSES: { min: number; max: number; color: [number, number, number, number] }[] = [
  { min: 27, max: 30, color: [255, 230, 0, 200] },
  { min: 30, max: 35, color: [255, 150, 0, 210] },
  { min: 35, max: 40, color: [240, 30, 0, 215] },
  { min: 40, max: 45, color: [190, 0, 150, 215] },
  { min: 45, max: 50, color: [100, 0, 190, 215] },
  { min: 50, max: 91, color: [20, 20, 20, 200] },
];

// Aspect wheel: N, NE, E, SE, S, SW, W, NW.
export const ASPECT_COLORS: [number, number, number][] = [
  [30, 60, 200],
  [80, 160, 230],
  [60, 190, 120],
  [190, 220, 60],
  [250, 200, 40],
  [250, 120, 40],
  [220, 50, 60],
  [140, 60, 180],
];
export const ASPECT_NAMES = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

export function tileUrl(template: string, z: number, x: number, y: number): string {
  return template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
}
