// Simulated Open-Meteo response: 7 days of winter mountain weather.
module.exports = function wxFixture(url) {
  const q = new globalThis.URL(url).searchParams;
  const ele = +(q.get('elevation') || 1500);
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const H = { time: [], temperature_2m: [], apparent_temperature: [], precipitation: [], snowfall: [], precipitation_probability: [], weather_code: [], cloud_cover: [], wind_speed_10m: [], wind_gusts_10m: [], wind_direction_10m: [], freezing_level_height: [] };
  const D = { time: [], weather_code: [], temperature_2m_max: [], temperature_2m_min: [], precipitation_sum: [], snowfall_sum: [], wind_gusts_10m_max: [], sunrise: [], sunset: [] };
  const codes = [1, 3, 73, 71, 2, 0, 61];
  for (let d = 0; d < 7; d++) {
    const day = new Date(d0.getTime() + d * 864e5), ds = iso(day);
    const fzBase = [2300, 2100, 1600, 1500, 1900, 2600, 2800][d];
    let tmax = -99, tmin = 99, psum = 0, ssum = 0, gmax = 0;
    for (let h = 0; h < 24; h++) {
      const fz = fzBase + 200 * Math.sin(((h - 9) / 24) * 2 * Math.PI);
      const t = (fz - ele) * 0.0065;
      const wind = 18 + 14 * Math.sin((h / 24) * Math.PI) + (d === 2 ? 25 : 0);
      const snowing = (d === 2 || d === 3) && h >= 6 && h <= 20, raining = d === 6 && h >= 10;
      const p = snowing ? 1.4 : raining ? 0.8 : 0;
      H.time.push(`${ds}T${String(h).padStart(2, '0')}:00`);
      H.temperature_2m.push(+t.toFixed(1)); H.apparent_temperature.push(+(t - wind / 6).toFixed(1));
      H.precipitation.push(p); H.snowfall.push(snowing && t < 1 ? +(p * 0.9).toFixed(2) : 0);
      H.precipitation_probability.push(snowing || raining ? 85 : 10);
      H.weather_code.push(snowing ? 73 : raining ? 61 : codes[d]); H.cloud_cover.push(snowing ? 100 : 30);
      H.wind_speed_10m.push(+wind.toFixed(0)); H.wind_gusts_10m.push(+(wind * 1.7).toFixed(0)); H.wind_direction_10m.push(300);
      H.freezing_level_height.push(Math.round(fz));
      tmax = Math.max(tmax, t); tmin = Math.min(tmin, t); psum += p; ssum += H.snowfall[H.snowfall.length - 1]; gmax = Math.max(gmax, wind * 1.7);
    }
    D.time.push(ds); D.weather_code.push(codes[d]); D.temperature_2m_max.push(+tmax.toFixed(1)); D.temperature_2m_min.push(+tmin.toFixed(1));
    D.precipitation_sum.push(+psum.toFixed(1)); D.snowfall_sum.push(+ssum.toFixed(1)); D.wind_gusts_10m_max.push(+gmax.toFixed(0));
    D.sunrise.push(`${ds}T08:28`); D.sunset.push(`${ds}T17:31`);
  }
  return { latitude: +q.get('latitude'), longitude: +q.get('longitude'), elevation: ele, timezone: 'Europe/Madrid', hourly: H, daily: D };
};
