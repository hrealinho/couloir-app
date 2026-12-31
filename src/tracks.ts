import { uid } from './db';
import { activityFromFit, activityFromText, type ActivityId } from './activities';

// [lon, lat, elevation (m) | null, time (ms epoch) | null]
export type Pt = [number, number, number | null, number | null];

export interface Waypoint {
  lon: number;
  lat: number;
  ele: number | null;
  name: string;
  desc?: string;
}

export interface TrackStats {
  distance: number; // m
  gain: number; // m
  loss: number; // m
  minEle: number | null;
  maxEle: number | null;
  duration: number | null; // ms
  movingTime: number | null; // ms
  start: number | null;
}

export interface Track {
  id: string;
  name: string;
  source: 'gpx' | 'fit' | 'recorded' | 'planned' | 'pins';
  segments: Pt[][];
  waypoints: Waypoint[];
  color: string;
  visible: boolean;
  createdAt: number;
  stats: TrackStats;
  fileName?: string;
  file?: Blob; // the original file, kept as-is
  folder?: string; // e.g. "Serra de Gredos"
  activity?: ActivityId;
  notes?: string; // your own notes about the track
  activityChecked?: boolean; // older imports: activity detection has been tried once
}

const COLORS = ['#e6194b', '#3c78ff', '#00a86b', '#ff7f00', '#a035d6', '#00b5c8', '#d6338a', '#6b8e23'];
export function pickColor(i: number) {
  return COLORS[i % COLORS.length];
}

export function haversine(a: Pt | number[], b: Pt | number[]): number {
  const R = 6371008.8;
  const toR = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toR;
  const dLon = (b[0] - a[0]) * toR;
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * toR) * Math.cos(b[1] * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function computeStats(segments: Pt[][]): TrackStats {
  let distance = 0, gain = 0, loss = 0, movingTime = 0;
  let minEle: number | null = null, maxEle: number | null = null;
  let tMin: number | null = null, tMax: number | null = null;
  const HYST = 4; // m: ignore elevation noise smaller than this
  for (const seg of segments) {
    let anchor: number | null = null;
    for (let i = 0; i < seg.length; i++) {
      const p = seg[i];
      if (i > 0) {
        const d = haversine(seg[i - 1], p);
        distance += d;
        const t0 = seg[i - 1][3], t1 = p[3];
        if (t0 != null && t1 != null) {
          const dt = t1 - t0;
          // count as moving if faster than 0.3 m/s and gap under 5 min
          if (dt > 0 && dt < 300000 && d / (dt / 1000) > 0.3) movingTime += dt;
        }
      }
      const e = p[2];
      if (e != null) {
        minEle = minEle == null ? e : Math.min(minEle, e);
        maxEle = maxEle == null ? e : Math.max(maxEle, e);
        if (anchor == null) anchor = e;
        else if (e - anchor >= HYST) { gain += e - anchor; anchor = e; }
        else if (anchor - e >= HYST) { loss += anchor - e; anchor = e; }
      }
      if (p[3] != null) {
        tMin = tMin == null ? p[3] : Math.min(tMin, p[3]);
        tMax = tMax == null ? p[3] : Math.max(tMax, p[3]);
      }
    }
  }
  return {
    distance, gain, loss, minEle, maxEle,
    duration: tMin != null && tMax != null ? tMax - tMin : null,
    movingTime: tMin != null ? movingTime : null,
    start: tMin,
  };
}

function num(s: string | null | undefined): number | null {
  if (s == null || s.trim() === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function child(el: Element, tag: string): Element | null {
  for (const c of Array.from(el.children)) if (c.localName === tag) return c;
  return null;
}
function childText(el: Element, tag: string): string | undefined {
  return child(el, tag)?.textContent?.trim() || undefined;
}
function byTag(el: Document | Element, tag: string): Element[] {
  return Array.from(el.getElementsByTagNameNS('*', tag));
}

function gpxPoint(el: Element): Pt {
  const t = childText(el, 'time');
  const time = t ? Date.parse(t) : NaN;
  return [
    Number(el.getAttribute('lon')),
    Number(el.getAttribute('lat')),
    num(childText(el, 'ele')),
    Number.isFinite(time) ? time : null,
  ];
}

export function parseGpx(text: string, fileName: string): Omit<Track, 'id' | 'color' | 'createdAt'> {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Not a valid GPX file');
  const segments: Pt[][] = [];
  for (const trk of byTag(doc, 'trk')) {
    for (const seg of byTag(trk, 'trkseg')) {
      const pts = byTag(seg, 'trkpt').map(gpxPoint);
      if (pts.length) segments.push(pts);
    }
  }
  for (const rte of byTag(doc, 'rte')) {
    const pts = byTag(rte, 'rtept').map(gpxPoint);
    if (pts.length) segments.push(pts);
  }
  const waypoints: Waypoint[] = byTag(doc, 'wpt').map((w) => ({
    lon: Number(w.getAttribute('lon')),
    lat: Number(w.getAttribute('lat')),
    ele: num(childText(w, 'ele')),
    name: childText(w, 'name') || 'Waypoint',
    desc: childText(w, 'desc') || childText(w, 'cmt'),
  }));
  if (!segments.length && !waypoints.length) throw new Error('GPX file has no tracks, routes or waypoints');
  const meta = byTag(doc, 'metadata')[0];
  const firstTrk = byTag(doc, 'trk')[0] || byTag(doc, 'rte')[0];
  const name =
    (firstTrk && childText(firstTrk, 'name')) ||
    (meta && childText(meta, 'name')) ||
    fileName.replace(/\.[^.]+$/, '');
  const type = firstTrk ? childText(firstTrk, 'type') : undefined;
  const desc = (firstTrk && childText(firstTrk, 'desc')) || (meta && childText(meta, 'desc'));
  const activity = activityFromText(type) ?? activityFromText(name, desc);
  return { name, source: 'gpx', segments, waypoints, visible: true, stats: computeStats(segments), fileName, activity };
}

const SEMI = 180 / 2 ** 31;

export async function parseFit(buf: ArrayBuffer, fileName: string): Promise<Omit<Track, 'id' | 'color' | 'createdAt'>> {
  const { Decoder, Stream } = await import('@garmin/fitsdk');
  const stream = Stream.fromArrayBuffer(buf);
  if (!Decoder.isFIT(stream)) throw new Error('Not a FIT file');
  const decoder = new Decoder(stream);
  const { messages, errors } = decoder.read({ convertDateTimesToDates: true, mergeHeartRates: false });
  if (errors?.length && !messages?.recordMesgs?.length) throw new Error('FIT decode failed: ' + errors[0]);
  const pts: Pt[] = [];
  for (const r of (messages.recordMesgs ?? []) as any[]) {
    if (r.positionLat == null || r.positionLong == null) continue;
    const ele = r.enhancedAltitude ?? r.altitude ?? null;
    const t = r.timestamp instanceof Date ? r.timestamp.getTime() : null;
    pts.push([r.positionLong * SEMI, r.positionLat * SEMI, ele, t]);
  }
  const waypoints: Waypoint[] = ((messages.coursePointMesgs ?? []) as any[])
    .filter((c) => c.positionLat != null)
    .map((c) => ({ lon: c.positionLong * SEMI, lat: c.positionLat * SEMI, ele: null, name: c.name || String(c.type ?? 'Point') }));
  if (!pts.length && !waypoints.length) throw new Error('FIT file has no GPS positions');
  const course = (messages.courseMesgs ?? [])[0] as any;
  const session = (messages.sessionMesgs ?? [])[0] as any;
  const sport = session?.sport ? String(session.sport).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/^./, (c) => c.toUpperCase()) : '';
  const startDate = pts[0]?.[3] ? new Date(pts[0][3]!).toLocaleDateString() : '';
  const name = course?.name || (sport ? `${sport} ${startDate}` : fileName.replace(/\.[^.]+$/, ''));
  const segments = pts.length ? [pts] : [];
  const activity = activityFromFit(session?.sport != null ? String(session.sport) : undefined, session?.subSport != null ? String(session.subSport) : undefined)
    ?? activityFromText(name);
  return { name, source: 'fit', segments, waypoints, visible: true, stats: computeStats(segments), fileName, activity };
}

export async function importFile(file: File, index: number): Promise<Track> {
  // Decide by content, not name: phone file pickers (e.g. Google Drive) can
  // hand over files without an extension.
  const head = new Uint8Array(await file.slice(0, 512).arrayBuffer());
  const isFit = head.length >= 12 && String.fromCharCode(...head.slice(8, 12)) === '.FIT';
  const text = isFit ? '' : new TextDecoder().decode(head);
  let parsed;
  if (isFit) parsed = await parseFit(await file.arrayBuffer(), file.name);
  else if (/<gpx[\s>]/i.test(text) || (/^\s*(\ufeff)?<\?xml/.test(text) && /\.gpx$/i.test(file.name)))
    parsed = parseGpx(await file.text(), file.name);
  else if (/<gpx[\s>]/i.test(await file.slice(0, 8192).text())) parsed = parseGpx(await file.text(), file.name);
  else throw new Error(`Not a GPX or FIT file: ${file.name}`);
  return { ...parsed, id: uid(), color: pickColor(index), createdAt: Date.now(), file };
}

function esc(s: string) {
  return s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
}

export function toGpx(t: Track): string {
  const pt = (tag: string, p: Pt) =>
    `<${tag} lat="${p[1].toFixed(7)}" lon="${p[0].toFixed(7)}">` +
    (p[2] != null ? `<ele>${p[2].toFixed(1)}</ele>` : '') +
    (p[3] != null ? `<time>${new Date(p[3]).toISOString()}</time>` : '') +
    `</${tag}>`;
  const wpts = t.waypoints
    .map(
      (w) =>
        `<wpt lat="${w.lat.toFixed(7)}" lon="${w.lon.toFixed(7)}">` +
        (w.ele != null ? `<ele>${w.ele.toFixed(1)}</ele>` : '') +
        `<name>${esc(w.name)}</name>${w.desc ? `<desc>${esc(w.desc)}</desc>` : ''}</wpt>`,
    )
    .join('\n');
  const segs = t.segments.map((s) => `<trkseg>\n${s.map((p) => pt('trkpt', p)).join('\n')}\n</trkseg>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Couloir" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><name>${esc(t.name)}</name>${t.notes ? `<desc>${esc(t.notes)}</desc>` : ''}</metadata>
${wpts}
${t.segments.length ? `<trk><name>${esc(t.name)}</name>\n${segs}\n</trk>` : ''}
</gpx>
`;
}

export function trackBounds(t: Track): [number, number, number, number] | null {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  const add = (lon: number, lat: number) => {
    w = Math.min(w, lon); e = Math.max(e, lon); s = Math.min(s, lat); n = Math.max(n, lat);
  };
  t.segments.forEach((seg) => seg.forEach((p) => add(p[0], p[1])));
  t.waypoints.forEach((p) => add(p.lon, p.lat));
  return Number.isFinite(w) ? [w, s, e, n] : null;
}
