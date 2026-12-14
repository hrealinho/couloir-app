// GPS track recording. GPS works with no cell signal; points are saved to
// IndexedDB as they arrive so a crash or a closed tab doesn't lose the track.
// In the Android app, a native foreground service keeps GPS running with the
// screen off; in a browser, the screen is kept awake instead.
import { kv } from './db';
import { haversine, type Pt } from './tracks';
import { isNative, BackgroundGeolocation, ensureNotificationPermission, type Fix } from './native';

export type RecState = 'idle' | 'recording' | 'paused';

interface Saved {
  segments: Pt[][];
  state: RecState;
  startedAt: number;
}

export class Recorder {
  state: RecState = 'idle';
  segments: Pt[][] = [];
  startedAt = 0;
  lastFix: Fix | null = null;
  readonly background = isNative; // records with the screen off
  onUpdate: () => void = () => {};
  onError: (msg: string) => void = () => {};
  private watchId: number | null = null;
  private nativeWatch: Promise<string> | null = null;
  private wakeLock: any = null;
  private dirty = 0;

  async restore(): Promise<boolean> {
    const s = await kv.get<Saved>('recording');
    if (!s || s.state === 'idle') return false;
    this.segments = s.segments;
    this.startedAt = s.startedAt;
    this.state = 'paused';
    this.onUpdate();
    return true;
  }

  start() {
    if (this.state === 'idle') {
      this.segments = [[]];
      this.startedAt = Date.now();
    } else if (this.state === 'paused') {
      this.segments.push([]);
    } else return;
    this.state = 'recording';
    this.watch();
    this.keepAwake();
    this.persist(true);
    this.onUpdate();
  }

  pause() {
    if (this.state !== 'recording') return;
    this.state = 'paused';
    this.unwatch();
    this.persist(true);
    this.onUpdate();
  }

  async stop(): Promise<Pt[][]> {
    this.unwatch();
    const segs = this.segments.filter((s) => s.length > 1);
    this.state = 'idle';
    this.segments = [];
    await kv.del('recording');
    this.releaseWake();
    this.onUpdate();
    return segs;
  }

  async discard() {
    await this.stop();
  }

  private watch() {
    if (isNative) return this.watchNative();
    if (!('geolocation' in navigator)) return this.onError('This device has no GPS / geolocation.');
    this.watchId = navigator.geolocation.watchPosition(
      (pos) => this.onFix(pos),
      (err) => this.onError('GPS: ' + err.message),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 60000 },
    );
  }
  private async watchNative() {
    await ensureNotificationPermission();
    if (this.state !== 'recording') return;
    this.nativeWatch = BackgroundGeolocation.addWatcher(
      {
        backgroundTitle: 'Couloir is recording',
        backgroundMessage: 'Recording your track. Tap to open.',
        requestPermissions: true,
        stale: false,
        distanceFilter: 2,
      },
      (loc, err) => {
        if (err) {
          this.onError(err.code === 'NOT_AUTHORIZED'
            ? 'Location permission denied. Allow it in Android Settings → Apps → Couloir → Permissions.'
            : 'GPS: ' + err.message);
          return;
        }
        if (loc) this.onFix({ coords: { latitude: loc.latitude, longitude: loc.longitude, accuracy: loc.accuracy, altitude: loc.altitude }, timestamp: loc.time ?? Date.now() });
      },
    );
  }

  private unwatch() {
    if (this.watchId != null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
    const w = this.nativeWatch;
    this.nativeWatch = null;
    w?.then((id) => BackgroundGeolocation.removeWatcher({ id })).catch(() => {});
  }

  private onFix(pos: Fix) {
    this.lastFix = pos;
    if (this.state !== 'recording') return;
    const c = pos.coords;
    if (c.accuracy > 50) return; // too poor to record
    const p: Pt = [c.longitude, c.latitude, c.altitude ?? null, pos.timestamp];
    const seg = this.segments[this.segments.length - 1];
    const last = seg[seg.length - 1];
    if (last && haversine(last, p) < Math.max(3, c.accuracy / 3)) return; // standing still / jitter
    seg.push(p);
    this.persist(false);
    this.onUpdate();
  }

  private persist(force: boolean) {
    if (!force && ++this.dirty < 5) return;
    this.dirty = 0;
    kv.set('recording', { segments: this.segments, state: this.state, startedAt: this.startedAt } satisfies Saved);
  }

  // Keep the screen (and therefore GPS in a browser) alive while recording.
  private async keepAwake() {
    if (isNative) return; // not needed: the native service records with the screen off
    try {
      this.wakeLock = await (navigator as any).wakeLock?.request('screen');
    } catch {
      /* not supported */
    }
  }
  private releaseWake() {
    this.wakeLock?.release?.();
    this.wakeLock = null;
  }
  reacquireWake() {
    if (this.state === 'recording') this.keepAwake();
  }
}
