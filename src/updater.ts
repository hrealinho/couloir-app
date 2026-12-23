// In-app updates for the Android app. On start (with signal) it asks GitHub for
// the newest release; if it's newer than this build, it offers to update. The
// APK is downloaded natively and handed to Android's installer, which asks the
// user to confirm. Android only installs it over the current app if it's
// signed with the same key, so only genuine builds can get in.
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { isNative } from './native';
import { kv } from './db';
import { toast, confirmDialog } from './ui';

const REPO = 'hrealinho/couloir-app';
const SNOOZE_MS = 12 * 3600 * 1000; // after "Cancel", ask again in 12 h

interface ApkUpdaterPlugin {
  latestTag(o: { repo: string }): Promise<{ tag: string }>;
  canInstall(): Promise<{ allowed: boolean }>;
  openInstallSettings(): Promise<void>;
  downloadAndInstall(o: { url: string }): Promise<void>;
  addListener(e: 'progress', f: (p: { done: number; total: number }) => void): Promise<PluginListenerHandle>;
}
const ApkUpdater = registerPlugin<ApkUpdaterPlugin>('ApkUpdater');

export async function currentBuild(): Promise<number> {
  const { App } = await import('@capacitor/app');
  return parseInt((await App.getInfo()).build, 10) || 0;
}

async function latestRelease(): Promise<{ build: number; url: string } | null> {
  // 1. Ask github.com where "latest release" points (native request, no hourly limit).
  try {
    const { tag } = await ApkUpdater.latestTag({ repo: REPO });
    const m = /^android-1\.0\.(\d+)$/.exec(tag);
    if (m) return { build: +m[1], url: `https://github.com/${REPO}/releases/download/${tag}/couloir.apk` };
  } catch {
    /* older app shell without this method, or no connection: try the API */
  }
  // 2. GitHub's API (limited to 60 requests an hour per internet address).
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: 'application/vnd.github+json' } });
  if (!res.ok) return null;
  const rel = await res.json();
  const m = /android-1\.0\.(\d+)/.exec(rel.tag_name ?? '');
  const asset = (rel.assets ?? []).find((a: any) => a.name === 'couloir.apk');
  if (!m || !asset?.browser_download_url) return null;
  return { build: +m[1], url: asset.browser_download_url };
}

let running = false;
let lastAuto = 0; // automatic checks: at most one an hour

// manual = from the Settings button: no snooze, and report "up to date"
export async function checkForUpdate(manual = false) {
  if (!isNative || running) return;
  if (!navigator.onLine) { if (manual) toast('You’re offline: can’t check for updates.'); return; }
  if (!manual) {
    if (Date.now() - lastAuto < 3600 * 1000) return;
    if (Date.now() < ((await kv.get<number>('updateSnoozeUntil')) ?? 0)) return;
    lastAuto = Date.now();
  }
  running = true;
  try {
    const [cur, rel] = await Promise.all([currentBuild(), latestRelease()]);
    if (!rel) { if (manual) toast('Couldn’t check for updates right now.'); return; }
    if (rel.build <= cur) { if (manual) toast(`Couloir is up to date (1.0.${cur})`); return; }
    const yes = await confirmDialog(
      'Update available',
      `Couloir 1.0.${rel.build} is ready (you have 1.0.${cur}). Your tracks, waypoints and offline maps are kept.`,
      'Update', false,
    );
    if (!yes) { await kv.set('updateSnoozeUntil', Date.now() + SNOOZE_MS); return; }
    await install(rel.url);
  } catch (e: any) {
    toast('Update failed: ' + (e?.message || e), { ms: 6000 });
  } finally {
    running = false;
  }
}

async function install(url: string) {
  if (!(await ApkUpdater.canInstall()).allowed) {
    const go = await confirmDialog(
      'Allow updates',
      'Android needs your permission once for Couloir to install its own updates. Turn on “Allow from this source”, then come back.',
      'Open settings', false,
    );
    if (!go) return;
    await ApkUpdater.openInstallSettings();
    // continue when the user returns from the settings screen
    const { App } = await import('@capacitor/app');
    const h = await App.addListener('resume', async () => {
      h.remove();
      if ((await ApkUpdater.canInstall()).allowed) install(url);
      else toast('Updates need “Allow from this source” turned on.');
    });
    return;
  }
  const sub = await ApkUpdater.addListener('progress', ({ done, total }) =>
    toast(total > 0 ? `Downloading update… ${Math.floor((100 * done) / total)}%` : 'Downloading update…', { ms: 4000 }));
  toast('Downloading update…', { ms: 4000 });
  try {
    await ApkUpdater.downloadAndInstall({ url });
    toast('Tap “Install” to finish the update', { ms: 6000 });
  } finally {
    sub.remove();
  }
}
