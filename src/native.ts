// Native (Android app) integrations. In the browser these are all no-ops, and
// the web code paths are used instead.
import { Capacitor, registerPlugin } from '@capacitor/core';
import type { BackgroundGeolocationPlugin } from '@capacitor-community/background-geolocation';

export const isNative = Capacitor.isNativePlatform();

export const BackgroundGeolocation = registerPlugin<BackgroundGeolocationPlugin>('BackgroundGeolocation');

// A location fix in the shape the app uses (compatible with GeolocationPosition).
export interface Fix {
  coords: { latitude: number; longitude: number; accuracy: number; altitude: number | null };
  timestamp: number;
}

// Android 13+ needs this permission to show the "recording" notification that
// keeps GPS running with the screen off.
export async function ensureNotificationPermission() {
  if (!isNative) return;
  try {
    const { LocalNotifications } = await import('@capacitor/local-notifications');
    const p = await LocalNotifications.checkPermissions();
    if (p.display !== 'granted') await LocalNotifications.requestPermissions();
  } catch {
    /* recording still works; the notification just isn't shown */
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// Write a file to the app cache and open Android's share sheet
// (save to Drive/Files, send to a watch app, email…).
export async function nativeShare(blob: Blob, name: string) {
  const [{ Filesystem, Directory }, { Share }] = await Promise.all([import('@capacitor/filesystem'), import('@capacitor/share')]);
  const { uri } = await Filesystem.writeFile({ path: name, data: await blobToBase64(blob), directory: Directory.Cache });
  await Share.share({ title: name, files: [uri] });
}

// Hardware back button: close whatever is open; otherwise send the app to the
// background (not quit), so a recording keeps going.
export async function onBackButton(handler: () => boolean) {
  if (!isNative) return;
  const { App } = await import('@capacitor/app');
  App.addListener('backButton', () => {
    if (!handler()) App.minimizeApp();
  });
}

// GPX/FIT files opened with Couloir ("Open with…") or shared to it.
interface IncomingFilesPlugin {
  takePending(): Promise<{ files: { name: string; data?: string; error?: string }[] }>;
  addListener(e: 'filesReceived', f: () => void): Promise<unknown>;
}
const IncomingFiles = registerPlugin<IncomingFilesPlugin>('IncomingFiles');

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function onIncomingFiles(handle: (files: File[], errors: string[]) => void) {
  if (!isNative) return;
  const take = async () => {
    try {
      const { files } = await IncomingFiles.takePending();
      if (!files.length) return;
      const ok: File[] = [], errors: string[] = [];
      for (const f of files) {
        if (f.data) ok.push(new File([base64ToBytes(f.data)], f.name));
        else errors.push(`${f.name}: ${f.error ?? 'couldn’t be read'}`);
      }
      handle(ok, errors);
    } catch (e: any) {
      handle([], [String(e?.message || e)]);
    }
  };
  // retainUntilConsumed: a file that arrives before this listener exists is still delivered
  await IncomingFiles.addListener('filesReceived', take);
  await take(); // a file that launched the app
}
