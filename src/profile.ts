// Elevation profile drawn on a canvas. Dragging over it moves a marker on the map.
import { haversine, type Track } from './tracks';
import { fmtDist, fmtEle, type Units } from './format';

export function drawProfile(
  canvas: HTMLCanvasElement,
  track: Track,
  units: Units,
  onHover: (lonlat: [number, number] | null) => void,
) {
  const pts: { d: number; e: number; lon: number; lat: number }[] = [];
  let d = 0;
  for (const seg of track.segments) {
    for (let i = 0; i < seg.length; i++) {
      if (i > 0) d += haversine(seg[i - 1], seg[i]);
      if (seg[i][2] != null) pts.push({ d, e: seg[i][2]!, lon: seg[i][0], lat: seg[i][1] });
    }
  }
  const ctx = canvas.getContext('2d')!;
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  ctx.scale(dpr, dpr);
  if (pts.length < 2) {
    ctx.fillStyle = '#888';
    ctx.font = '13px system-ui';
    ctx.fillText('No elevation data in this track', 10, H / 2);
    return;
  }
  const pad = { l: 44, r: 8, t: 8, b: 18 };
  const maxD = pts[pts.length - 1].d || 1;
  let lo = Infinity, hi = -Infinity;
  pts.forEach((p) => { lo = Math.min(lo, p.e); hi = Math.max(hi, p.e); });
  const span = Math.max(hi - lo, 20);
  lo -= span * 0.05; hi = lo + span * 1.1;
  const X = (v: number) => pad.l + (v / maxD) * (W - pad.l - pad.r);
  const Y = (v: number) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);

  const base = () => {
    ctx.clearRect(0, 0, W, H);
    ctx.font = '10px system-ui';
    ctx.fillStyle = '#666';
    ctx.strokeStyle = '#e3e3e3';
    ctx.lineWidth = 1;
    for (let k = 0; k <= 3; k++) {
      const v = lo + ((hi - lo) * k) / 3;
      ctx.beginPath(); ctx.moveTo(pad.l, Y(v)); ctx.lineTo(W - pad.r, Y(v)); ctx.stroke();
      ctx.fillText(fmtEle(v, units), 2, Y(v) + 3);
    }
    ctx.fillText(fmtDist(maxD, units), W - pad.r - 40, H - 4);
    ctx.beginPath();
    ctx.moveTo(X(0), Y(lo));
    pts.forEach((p) => ctx.lineTo(X(p.d), Y(p.e)));
    ctx.lineTo(X(maxD), Y(lo));
    ctx.closePath();
    ctx.fillStyle = track.color + '40';
    ctx.fill();
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(X(p.d), Y(p.e)) : ctx.moveTo(X(p.d), Y(p.e))));
    ctx.strokeStyle = track.color;
    ctx.lineWidth = 2;
    ctx.stroke();
  };
  base();

  const move = (ev: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    const dd = ((ev.clientX - r.left - pad.l) / (W - pad.l - pad.r)) * maxD;
    if (dd < 0 || dd > maxD) return;
    let best = pts[0];
    for (const p of pts) if (Math.abs(p.d - dd) < Math.abs(best.d - dd)) best = p;
    base();
    ctx.strokeStyle = '#111';
    ctx.beginPath(); ctx.moveTo(X(best.d), pad.t); ctx.lineTo(X(best.d), H - pad.b); ctx.stroke();
    ctx.fillStyle = '#111';
    ctx.font = 'bold 11px system-ui';
    const label = `${fmtEle(best.e, units)} · ${fmtDist(best.d, units)}`;
    const tx = Math.min(X(best.d) + 4, W - ctx.measureText(label).width - 4);
    ctx.fillText(label, tx, pad.t + 10);
    onHover([best.lon, best.lat]);
  };
  canvas.onpointermove = move;
  canvas.onpointerdown = move;
  canvas.onpointerleave = () => { base(); onHover(null); };
}
