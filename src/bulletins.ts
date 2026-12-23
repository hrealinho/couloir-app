// Official avalanche bulletins for the area on screen. The app links to them
// rather than copying their content: the bulletin itself is what you should
// read, and the services change their formats often.

export interface Bulletin { name: string; area: string; url: string }

type Box = [number, number, number, number]; // w, s, e, n
const inBox = (lon: number, lat: number, [w, s, e, n]: Box) => lon >= w && lon <= e && lat >= s && lat <= n;

const EAWS: Bulletin = { name: 'European avalanche services', area: 'Map of all European bulletins', url: 'https://www.avalanches.org/' };

const REGIONS: { box: Box; list: Bulletin[] }[] = [
  {
    box: [-2.2, 42.0, 3.4, 43.4], // Pyrenees
    list: [
      { name: 'AEMET', area: 'Spanish Pyrenees (Navarra, Aragón, Catalonia)', url: 'https://www.aemet.es/es/eltiempo/prediccion/montana' },
      { name: 'Météo-France', area: 'French Pyrenees', url: 'https://meteofrance.com/meteo-montagne' },
      { name: 'ICGC', area: 'Catalan Pyrenees', url: 'https://bpa.icgc.cat/' },
      { name: 'Lauegi', area: 'Val d’Aran', url: 'https://lauegi.report/' },
    ],
  },
  {
    box: [-9.6, 35.9, 4.4, 43.9], // rest of Spain / Portugal
    list: [{ name: 'AEMET', area: 'Spanish mountains', url: 'https://www.aemet.es/es/eltiempo/prediccion/montana' }],
  },
  {
    box: [5.0, 43.5, 16.6, 48.5], // Alps
    list: [
      { name: 'SLF', area: 'Switzerland', url: 'https://www.slf.ch/' },
      { name: 'Météo-France', area: 'French Alps', url: 'https://meteofrance.com/meteo-montagne' },
      { name: 'Lawinen.at', area: 'Austria', url: 'https://www.lawinen.at/' },
      { name: 'AINEVA', area: 'Italian Alps', url: 'https://www.aineva.it/' },
    ],
  },
  { box: [-141, 41.5, -52, 72], list: [{ name: 'Avalanche Canada', area: 'Canada', url: 'https://www.avalanche.ca/' }] },
  { box: [-170, 24, -66, 72], list: [{ name: 'Avalanche.org', area: 'United States', url: 'https://avalanche.org/' }] },
];

const EUROPE: Box = [-25, 34, 45, 72];

export function bulletinsFor(lon: number, lat: number): Bulletin[] {
  // Canada's box overlaps the northern US: prefer the US list below the 49th parallel.
  const hits = REGIONS.filter((r) => inBox(lon, lat, r.box));
  let region = hits[0];
  if (region?.list[0].name === 'Avalanche Canada' && lat < 49 && lon > -125) region = hits.find((r) => r.list[0].name === 'Avalanche.org') ?? region;
  const list = region ? [...region.list] : [];
  if (inBox(lon, lat, EUROPE)) list.push(EAWS);
  return list;
}
