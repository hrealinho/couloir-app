// Mountain weather from Open-Meteo (free, no key). Forecasts are requested for
// the point's real elevation, so a summit gets summit temperatures. The last
// forecast for each place is kept on the device so it can still be read with
// no signal (with its age shown).
import { kv } from './db';
import type { Units } from './format';

export interface Forecast {
  fetchedAt: number;
  lat: number;
  lon: number;
  elevation: number;
  timezone: string;
  hourly: {
    time: string[]; // local ISO, e.g. 2026-12-23T09:00
    temp: number[]; // °C
    feels: number[]; // °C
    precip: number[]; // mm
    snow: number[]; // cm
    pop: (number | null)[]; // % chance of precipitation
    code: number[]; // WMO weather code
    cloud: number[]; // %
    wind: number[]; // km/h
    gust: number[]; // km/h
    windDir: number[]; // degrees the wind comes FROM
    freezing: (number | null)[]; // m above sea level
  };
  daily: {
    date: string[]; // YYYY-MM-DD
    code: number[];
    tmax: number[];
    tmin: number[];
    precip: number[];
    snow: number[];
    gust: number[];
    sunrise: string[];
    sunset: string[];
  };
}

export interface ForecastResult {
  forecast: Forecast;
  stale: boolean; // shown from the saved copy because a fresh one couldn't be fetched
  error?: string;
}

const FRESH_MS = 60 * 60 * 1000; // re-fetch after an hour
const KEEP = 60; // saved forecasts (most recently used)

function keyFor(lon: number, lat: number, ele: number | null) {
  return `wx:${lat.toFixed(2)},${lon.toFixed(2)},${ele == null ? 'x' : Math.round(ele / 100) * 100}`;
}

async function remember(key: string) {
  const idx = ((await kv.get<string[]>('wxIndex')) ?? []).filter((k) => k !== key);
  idx.unshift(key);
  for (const old of idx.splice(KEEP)) await kv.del(old);
  await kv.set('wxIndex', idx);
}

export async function getForecast(lon: number, lat: number, ele: number | null, forceRefresh = false): Promise<ForecastResult> {
  const key = keyFor(lon, lat, ele);
  const saved = await kv.get<Forecast>(key);
  if (saved && !forceRefresh && Date.now() - saved.fetchedAt < FRESH_MS) return { forecast: saved, stale: false };
  try {
    const q = new URLSearchParams({
      latitude: lat.toFixed(4),
      longitude: lon.toFixed(4),
      hourly: 'temperature_2m,apparent_temperature,precipitation,snowfall,precipitation_probability,weather_code,cloud_cover,wind_speed_10m,wind_gusts_10m,wind_direction_10m,freezing_level_height',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum,wind_gusts_10m_max,sunrise,sunset',
      timezone: 'auto',
      forecast_days: '7',
      wind_speed_unit: 'kmh',
    });
    if (ele != null) q.set('elevation', String(Math.round(ele)));
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 12000);
    const res = await fetch('https://api.open-meteo.com/v1/forecast?' + q, { signal: ctl.signal }).finally(() => clearTimeout(timer));
    if (!res.ok) throw new Error(`Weather service answered ${res.status}`);
    const j = await res.json();
    const h = j.hourly, d = j.daily;
    if (!h?.time?.length || !d?.time?.length) throw new Error('Weather service sent no forecast');
    const forecast: Forecast = {
      fetchedAt: Date.now(), lat, lon, elevation: ele ?? j.elevation ?? 0, timezone: j.timezone ?? '',
      hourly: {
        time: h.time, temp: h.temperature_2m, feels: h.apparent_temperature, precip: h.precipitation, snow: h.snowfall,
        pop: h.precipitation_probability ?? [], code: h.weather_code, cloud: h.cloud_cover, wind: h.wind_speed_10m,
        gust: h.wind_gusts_10m, windDir: h.wind_direction_10m, freezing: h.freezing_level_height ?? [],
      },
      daily: {
        date: d.time, code: d.weather_code, tmax: d.temperature_2m_max, tmin: d.temperature_2m_min, precip: d.precipitation_sum,
        snow: d.snowfall_sum, gust: d.wind_gusts_10m_max, sunrise: d.sunrise, sunset: d.sunset,
      },
    };
    await kv.set(key, forecast);
    await remember(key);
    return { forecast, stale: false };
  } catch (e: any) {
    const error = !navigator.onLine ? 'No connection'
      : e?.name === 'AbortError' ? 'The weather service didn’t answer'
      : e instanceof TypeError ? 'Couldn’t reach the weather service' // what fetch throws with no signal
      : e?.message || String(e);
    if (saved) return { forecast: saved, stale: true, error };
    throw new Error(error);
  }
}

// ---------- presentation helpers ----------

export function wxIcon(code: number): string {
  if (code === 0) return '☀️';
  if (code === 1) return '🌤️';
  if (code === 2) return '⛅';
  if (code === 3) return '☁️';
  if (code === 45 || code === 48) return '🌫️';
  if (code >= 51 && code <= 57) return '🌦️';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return '🌨️';
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return '🌧️';
  if (code >= 95) return '⛈️';
  return '☁️';
}

export function wxLabel(code: number): string {
  if (code === 0) return 'Clear';
  if (code === 1) return 'Mostly clear';
  if (code === 2) return 'Partly cloudy';
  if (code === 3) return 'Overcast';
  if (code === 45 || code === 48) return 'Fog';
  if (code >= 51 && code <= 57) return 'Drizzle';
  if (code === 66 || code === 67) return 'Freezing rain';
  if (code >= 61 && code <= 65) return 'Rain';
  if (code >= 71 && code <= 77) return 'Snow';
  if (code >= 80 && code <= 82) return 'Showers';
  if (code === 85 || code === 86) return 'Snow showers';
  if (code >= 95) return 'Thunderstorm';
  return 'Cloudy';
}

export const fmtTemp = (c: number | null | undefined, u: Units) =>
  c == null || !Number.isFinite(c) ? '–' : u === 'imperial' ? `${Math.round((c * 9) / 5 + 32)}°F` : `${Math.round(c)}°C`;
export const fmtWind = (kmh: number | null | undefined, u: Units) =>
  kmh == null || !Number.isFinite(kmh) ? '–' : u === 'imperial' ? `${Math.round(kmh / 1.609)} mph` : `${Math.round(kmh)} km/h`;
export const windNum = (kmh: number, u: Units) => (u === 'imperial' ? Math.round(kmh / 1.609) : Math.round(kmh));
export function fmtPrecip(mm: number, snowCm: number, u: Units): string {
  if (snowCm >= 0.1) return u === 'imperial' ? `${(snowCm / 2.54).toFixed(1)} in snow` : `${snowCm.toFixed(snowCm < 10 ? 1 : 0)} cm snow`;
  if (mm >= 0.1) return u === 'imperial' ? `${(mm / 25.4).toFixed(2)} in` : `${mm.toFixed(mm < 10 ? 1 : 0)} mm`;
  return '';
}
const DIRS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
export const windFrom = (deg: number) => DIRS[Math.round(deg / 45) % 8];

export function ageText(fetchedAt: number): string {
  const min = Math.round((Date.now() - fetchedAt) / 60000);
  if (min < 2) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

// Hour indexes of one day (by date string) in the hourly arrays.
export function hoursOfDay(f: Forecast, date: string): number[] {
  const out: number[] = [];
  f.hourly.time.forEach((t, i) => { if (t.startsWith(date)) out.push(i); });
  return out;
}

// The hours worth listing for a day: every second hour, and for today only
// from the current hour on (the past isn't a forecast).
export function listedHours(f: Forecast, date: string): number[] {
  const n = new Date();
  const pad = (v: number) => String(v).padStart(2, '0');
  const nowIso = `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}T${pad(n.getHours())}`;
  let hours = hoursOfDay(f, date);
  const upcoming = hours.filter((i) => f.hourly.time[i].slice(0, 13) >= nowIso);
  if (upcoming.length >= 2) hours = upcoming;
  return hours.filter((_, k) => k % 2 === 0);
}

export function dayName(date: string, i: number): string {
  if (i === 0) return 'Today';
  const d = new Date(date + 'T12:00:00');
  return d.toLocaleDateString(undefined, { weekday: 'short' });
}
