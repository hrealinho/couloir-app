// The weather sheet: a point forecast (any spot, at its real elevation) or a
// track forecast (start and high point side by side).
import { esc, fmtEle, type Units } from './format';
import {
  wxIcon, wxLabel, fmtTemp, fmtWind, windNum, fmtPrecip, windFrom, ageText, hoursOfDay, listedHours, dayName,
  type Forecast, type ForecastResult,
} from './weather';
import { bulletinsFor } from './bulletins';
import { ICONS } from './icons';

export interface WxPoint { lon: number; lat: number; ele: number | null; label: string }

export interface WxState {
  mode: 'point' | 'track';
  title: string;
  a: WxPoint; // the point, or the track's start
  b?: WxPoint; // the track's high point
  trackId?: string;
  routeMin?: number | null;
  routeMax?: number | null;
  day: number;
  ra?: ForecastResult;
  rb?: ForecastResult;
  loading: boolean;
  error?: string;
}

const time = (iso: string) => iso.slice(11, 16);

function dayStrip(f: Forecast, sel: number, u: Units) {
  return `<div class="wx-days">${f.daily.date.map((d, i) => {
    const wet = fmtPrecip(f.daily.precip[i] ?? 0, f.daily.snow[i] ?? 0, u);
    return `<button class="wx-day ${i === sel ? 'on' : ''}" data-day="${i}">
      <span class="wx-dname">${dayName(d, i)}</span>
      <span class="wx-dicon">${wxIcon(f.daily.code[i])}</span>
      <span class="wx-dtemp">${fmtTemp(f.daily.tmax[i], u).replace(/°[CF]/, '°')}<small>${fmtTemp(f.daily.tmin[i], u).replace(/°[CF]/, '°')}</small></span>
      <span class="wx-dwet">${wet ? esc(wet.replace(' snow', '')) + (wet.includes('snow') ? ' ❄' : '') : '&nbsp;'}</span>
    </button>`;
  }).join('')}</div>`;
}

function freezingRange(f: Forecast, hours: number[]): [number, number] | null {
  const v = hours.map((i) => f.hourly.freezing[i]).filter((x): x is number => x != null && Number.isFinite(x));
  return v.length ? [Math.min(...v), Math.max(...v)] : null;
}

function statusLine(s: WxState): string {
  const rs = [s.ra, s.rb].filter(Boolean) as ForecastResult[];
  const oldest = Math.min(...rs.map((r) => r.forecast.fetchedAt));
  const stale = rs.some((r) => r.stale);
  return `
    <div class="wx-status">
      <span>Updated ${ageText(oldest)}</span>
      <button class="btn small" id="wx-refresh">Refresh</button>
    </div>
    ${stale ? `<div class="warn">${esc(rs.find((r) => r.stale)?.error || 'No connection')}: showing the forecast saved ${ageText(oldest)}. Check it again when you have signal.</div>` : ''}`;
}

function bulletinsHtml(p: WxPoint) {
  const list = bulletinsFor(p.lon, p.lat);
  if (!list.length) return '';
  return `<div class="group"><h3>Avalanche bulletin</h3>
    ${list.map((b) => `<a class="row linkrow" href="${esc(b.url)}" target="_blank" rel="noopener">
      <div class="grow"><div class="title">${esc(b.name)}</div><div class="sub">${esc(b.area)}</div></div><span class="chev">${ICONS.chevron}</span></a>`).join('')}
    <div class="note">Opens the official bulletin in your browser (needs signal). The weather here is no substitute for it.</div>
  </div>`;
}

function pointBody(s: WxState, u: Units): string {
  const f = s.ra!.forecast;
  const date = f.daily.date[s.day];
  const hours = hoursOfDay(f, date);
  const fr = freezingRange(f, hours);
  const rows = listedHours(f, date).map((i) => {
    const h = f.hourly;
    const wet = fmtPrecip(h.precip[i] ?? 0, h.snow[i] ?? 0, u);
    return `<div class="wx-row">
      <span class="wx-t">${time(h.time[i])}</span>
      <span class="wx-i">${wxIcon(h.code[i])}</span>
      <span class="wx-temp"><b>${fmtTemp(h.temp[i], u)}</b><small>feels ${fmtTemp(h.feels[i], u).replace(/°[CF]/, '°')}</small></span>
      <span class="wx-wind"><b>${windFrom(h.windDir[i])} ${windNum(h.wind[i], u)}</b><small>gusts ${windNum(h.gust[i], u)}</small></span>
      <span class="wx-wet">${wet ? esc(wet) : h.pop[i] ? `${h.pop[i]}%` : '–'}</span>
      <span class="wx-fz">${h.freezing[i] != null ? fmtEle(h.freezing[i], u) : '–'}</span>
    </div>`;
  }).join('');
  return `
    ${dayStrip(f, s.day, u)}
    <div class="wx-summary">
      <b>${wxIcon(f.daily.code[s.day])} ${wxLabel(f.daily.code[s.day])}</b>
      <span>☀ ${time(f.daily.sunrise[s.day])}–${time(f.daily.sunset[s.day])}</span>
      <span>Gusts to ${fmtWind(f.daily.gust[s.day], u)}</span>
      ${fr ? `<span>0° level ${fmtEle(fr[0], u)}${Math.abs(fr[1] - fr[0]) > 100 ? `–${fmtEle(fr[1], u)}` : ''}</span>` : ''}
    </div>
    <div class="wx-table">
      <div class="wx-row wx-head"><span>Time</span><span></span><span>Temp</span><span>Wind (${u === 'imperial' ? 'mph' : 'km/h'})</span><span>Rain/snow</span><span>0° level</span></div>
      ${rows}
    </div>`;
}

function trackBody(s: WxState, u: Units): string {
  const fa = s.ra!.forecast, fb = s.rb!.forecast;
  const date = fb.daily.date[s.day];
  const ha = hoursOfDay(fa, date), hb = hoursOfDay(fb, date);
  const fr = freezingRange(fb, hb);
  // Where the freezing level sits against the route, around midday.
  let fzLine = '';
  const noon = hb.find((i) => fb.hourly.time[i].endsWith('12:00')) ?? hb[Math.floor(hb.length / 2)];
  const fz = noon != null ? fb.hourly.freezing[noon] : null;
  if (fz != null && s.routeMin != null && s.routeMax != null) {
    if (fz >= s.routeMax) fzLine = `Midday 0° level ${fmtEle(fz, u)}: the whole route is below it (above freezing).`;
    else if (fz <= s.routeMin) fzLine = `Midday 0° level ${fmtEle(fz, u)}: the whole route is above it (below freezing).`;
    else fzLine = `Midday 0° level ${fmtEle(fz, u)}: the top ${fmtEle(s.routeMax - fz, u)} of the route is above it (below freezing).`;
  }
  const cell = (f: Forecast, i: number | undefined) => i == null ? '<span class="wx-cell">–</span>' : `<span class="wx-cell">
      <span class="wx-i">${wxIcon(f.hourly.code[i])}</span>
      <span><b>${fmtTemp(f.hourly.temp[i], u)}</b><small>${windFrom(f.hourly.windDir[i])} ${windNum(f.hourly.wind[i], u)} · gusts ${windNum(f.hourly.gust[i], u)}</small>
      ${fmtPrecip(f.hourly.precip[i] ?? 0, f.hourly.snow[i] ?? 0, u) ? `<small class="wet">${esc(fmtPrecip(f.hourly.precip[i] ?? 0, f.hourly.snow[i] ?? 0, u))}</small>` : ''}</span></span>`;
  const rows = listedHours(fb, date).map((i) => `<div class="wx-row2">
      <span class="wx-t">${time(fb.hourly.time[i])}</span>${cell(fa, ha[hb.indexOf(i)])}${cell(fb, i)}</div>`).join('');
  return `
    ${dayStrip(fb, s.day, u)}
    <div class="wx-summary">
      <b>${wxIcon(fb.daily.code[s.day])} ${wxLabel(fb.daily.code[s.day])} at the top</b>
      <span>☀ ${time(fb.daily.sunrise[s.day])}–${time(fb.daily.sunset[s.day])}</span>
      <span>Gusts to ${fmtWind(fb.daily.gust[s.day], u)}</span>
      ${fr ? `<span>0° level ${fmtEle(fr[0], u)}${Math.abs(fr[1] - fr[0]) > 100 ? `–${fmtEle(fr[1], u)}` : ''}</span>` : ''}
    </div>
    ${fzLine ? `<div class="wx-fzline">${esc(fzLine)}</div>` : ''}
    <div class="wx-table">
      <div class="wx-row2 wx-head"><span>Time</span><span>${esc(s.a.label)} · ${fmtEle(s.a.ele, u)}</span><span>${esc(s.b!.label)} · ${fmtEle(s.b!.ele, u)}</span></div>
      ${rows}
    </div>`;
}

export function weatherHtml(s: WxState, u: Units): string {
  const where = s.mode === 'point'
    ? `<div class="wx-where">Forecast for <b>${s.a.ele != null ? fmtEle(s.a.ele, u) : 'this point'}</b> · ${s.a.lat.toFixed(4)}, ${s.a.lon.toFixed(4)}</div>`
    : '';
  if (s.loading && !s.ra) return `${where}<div class="empty">Loading forecast…</div>`;
  if (s.error && !s.ra) return `${where}<div class="warn">Couldn’t get the forecast: ${esc(s.error)}. No saved forecast for this place yet.</div>
    <div class="btns"><button class="btn primary" id="wx-refresh">Try again</button></div>${bulletinsHtml(s.b ?? s.a)}`;
  if (!s.ra || (s.mode === 'track' && !s.rb)) return `${where}<div class="empty">Loading forecast…</div>`;
  return `${where}${statusLine(s)}${s.mode === 'track' ? trackBody(s, u) : pointBody(s, u)}${bulletinsHtml(s.b ?? s.a)}
    <div class="note small">Weather: Open-Meteo. Mountain weather changes fast and forecasts are for a ~1–10 km grid; local wind and cloud can differ.</div>`;
}
