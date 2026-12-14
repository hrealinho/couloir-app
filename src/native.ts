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
