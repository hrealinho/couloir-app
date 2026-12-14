// Elevation profile on a canvas. Sections are tinted by the steepness of the
// terrain underneath (slope-angle colours); dragging moves a marker on the map.
import { haversine, type Track } from './tracks';
import { fmtDist, fmtEle, type Units } from './format';
import { SLOPE_CLASSES } from './sources';

export interface Series {
  d: number[]; // cumulative distance, m
  e: (number | null)[]; // elevation, m
  s: number[]; // terrain slope, degrees (NaN = unknown)
  ll: [number, number][];
}

// Downsample a track to at most `max` points, evenly by distance.
export function trackSeries(track: Track, max = 700): Series {
  const all: { d: number; e: number | null; ll: [number, number] }[] = [];
  let d = 0;
  for (const seg of track.segments)
    seg.forEach((p, i) => {
      if (i > 0) d += haversine(seg[i - 1], p);
      all.push({ d, e: p[2], ll: [p[0], p[1]] });
    });
  const step = Math.max(1, Math.ceil(all.length / max));
  const pick = all.filter((_, i) => i % step === 0 || i === all.length - 1);
  return { d: pick.map((p) => p.d), e: pick.map((p) => p.e), s: pick.map(() => NaN), ll: pick.map((p) => p.ll) };
}

// Median of a 5-sample window: steady colours along the profile instead of flicker.
export function smoothSlopes(s: number[]): number[] {
  return s.map((_, i) => {
    const w = s.slice(Math.max(0, i - 2), i + 3).filter(Number.isFinite).sort((a, b) => a - b);
    return w.length ? w[Math.floor(w.length / 2)] : NaN;
  });
}

function slopeColor(s: number): string | null {
  const k = SLOPE_CLASSES.find((c) => s >= c.min && s < c.max);
  return k ? `rgb(${k.color[0]},${k.color[1]},${k.color[2]})` : null;
}

export function drawProfile(
  canvas: HTMLCanvasElement,
  series: Series,
  color: string,
  units: Units,
  onHover: (lonlat: [number, number] | null) => void,
) {
  const idx = series.e.map((e, i) => (e != null && Number.isFinite(e) ? i : -1)).filter((i) => i >= 0);
  const ctx = canvas.getContext('2d')!;
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (idx.length < 2) {
    ctx.fillStyle = '#8a96a3';
    ctx.font = '13px system-ui';
    ctx.fillText('No elevation data', 12, H / 2);
    return;
  }
  const pad = { l: 46, r: 10, t: 22, b: 20 };
  const maxD = series.d[series.d.length - 1] || 1;
  let lo = Infinity, hi = -Infinity;
  idx.forEach((i) => { lo = Math.min(lo, series.e[i]!); hi = Math.max(hi, series.e[i]!); });
  const span = Math.max(hi - lo, 30);
  lo -= span * 0.08; hi = lo + span * 1.16;
  const X = (v: number) => pad.l + (v / maxD) * (W - pad.l - pad.r);
  const Y = (v: number) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
  const css = getComputedStyle(document.documentElement);
  const ink = css.getPropertyValue('--muted').trim() || '#667';
  const grid = css.getPropertyValue('--line').trim() || '#e3e3e3';

  const base = () => {
    ctx.clearRect(0, 0, W, H);
    ctx.font = '10px system-ui';
    ctx.fillStyle = ink;
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    for (let k = 0; k <= 3; k++) {
      const v = lo + ((hi - lo) * (k + 0.5)) / 4;
      ctx.beginPath(); ctx.moveTo(pad.l, Y(v)); ctx.lineTo(W - pad.r, Y(v)); ctx.stroke();
      ctx.fillText(fmtEle(v, units), 2, Y(v) + 3);
    }
    ctx.textAlign = 'right';
    ctx.fillText(fmtDist(maxD, units), W - pad.r, H - 5);
    ctx.textAlign = 'left';
    ctx.fillText('0', pad.l, H - 5);
    // One smooth area under the line...
    ctx.beginPath();
    ctx.moveTo(X(series.d[idx[0]]), Y(lo));
    idx.forEach((i) => ctx.lineTo(X(series.d[i]), Y(series.e[i]!)));
    ctx.lineTo(X(series.d[idx[idx.length - 1]]), Y(lo));
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.2;
    ctx.fill();
    // ...then solid bands where the terrain underneath is 27° or steeper.
    // Consecutive samples of the same class are merged into one shape, so
    // there are no hairline seams between them.
    ctx.globalAlpha = 0.85;
    let j = 1;
    while (j < idx.length) {
      const c = slopeColor(series.s[idx[j]]);
      if (!c) { j++; continue; }
      let k = j;
      while (k + 1 < idx.length && slopeColor(series.s[idx[k + 1]]) === c) k++;
      ctx.beginPath();
      ctx.moveTo(X(series.d[idx[j - 1]]), Y(lo));
      for (let m = j - 1; m <= k; m++) ctx.lineTo(X(series.d[idx[m]]), Y(series.e[idx[m]]!));
      ctx.lineTo(X(series.d[idx[k]]), Y(lo));
      ctx.closePath();
      ctx.fillStyle = c;
      ctx.fill();
      j = k + 1;
    }
    ctx.globalAlpha = 1;
    ctx.beginPath();
    idx.forEach((i, j) => (j ? ctx.lineTo(X(series.d[i]), Y(series.e[i]!)) : ctx.moveTo(X(series.d[i]), Y(series.e[i]!))));
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
  };
  base();

  const move = (ev: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    const dd = Math.max(0, Math.min(maxD, ((ev.clientX - r.left - pad.l) / (W - pad.l - pad.r)) * maxD));
    let best = idx[0];
    for (const i of idx) if (Math.abs(series.d[i] - dd) < Math.abs(series.d[best] - dd)) best = i;
    base();
    const x = X(series.d[best]), y = Y(series.e[best]!);
    ctx.strokeStyle = '#13202e';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, pad.t - 4); ctx.lineTo(x, H - pad.b); ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(x, y, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = color; ctx.lineWidth = 2.5; ctx.stroke();
    const s = series.s[best];
    const label = `${fmtEle(series.e[best], units)} · ${fmtDist(series.d[best], units)}${Number.isFinite(s) ? ` · ${Math.round(s)}°` : ''}`;
    ctx.font = '600 11px system-ui';
    const w = ctx.measureText(label).width + 12;
    const lx = Math.max(pad.l, Math.min(x - w / 2, W - pad.r - w));
    ctx.fillStyle = '#13202e';
    ctx.beginPath(); ctx.roundRect(lx, 2, w, 17, 6); ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.fillText(label, lx + 6, 14);
    onHover(series.ll[best]);
  };
  canvas.onpointermove = move;
  canvas.onpointerdown = (e) => { canvas.setPointerCapture(e.pointerId); move(e); };
  canvas.onpointerup = canvas.onpointercancel = () => { base(); onHover(null); };
  canvas.onpointerleave = (e) => { if (e.pointerType === 'mouse') { base(); onHover(null); } };
}
