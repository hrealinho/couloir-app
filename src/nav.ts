// Navigate to a waypoint: live distance, bearing and climb from your GPS
// position. GPS needs no signal.
import { haversine } from './tracks';
import { kv } from './db';

export interface NavTarget {
  lon: number;
  lat: number;
  name: string;
  ele: number | null;
}

export function bearing(from: [number, number], to: [number, number]): number {
  const toR = Math.PI / 180;
  const y = Math.sin((to[0] - from[0]) * toR) * Math.cos(to[1] * toR);
  const x =
    Math.cos(from[1] * toR) * Math.sin(to[1] * toR) -
    Math.sin(from[1] * toR) * Math.cos(to[1] * toR) * Math.cos((to[0] - from[0]) * toR);
  return ((Math.atan2(y, x) / toR) + 360) % 360;
}

const CARD = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const cardinal = (deg: number) => CARD[Math.round(deg / 22.5) % 16];

export class Navigator {
  target: NavTarget | null = null;
  pos: GeolocationPosition | null = null;
  error = '';
  onUpdate: () => void = () => {};
  private watchId: number | null = null;

  async restore() {
    const t = await kv.get<NavTarget>('navTarget');
    if (t) this.start(t);
  }

  start(t: NavTarget) {
    this.target = t;
    this.error = '';
    kv.set('navTarget', t);
    if (this.watchId == null && 'geolocation' in navigator) {
      this.watchId = navigator.geolocation.watchPosition(
        (p) => { this.pos = p; this.error = ''; this.onUpdate(); },
        (e) => { this.error = e.message; this.onUpdate(); },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 60000 },
      );
    }
    this.onUpdate();
  }

  stop() {
    if (this.watchId != null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
    this.target = null;
    kv.del('navTarget');
    this.onUpdate();
  }

  info() {
    if (!this.target || !this.pos) return null;
    const here: [number, number] = [this.pos.coords.longitude, this.pos.coords.latitude];
    const there: [number, number] = [this.target.lon, this.target.lat];
    return { here, there, distance: haversine(here, there), bearing: bearing(here, there), accuracy: this.pos.coords.accuracy };
  }
}
