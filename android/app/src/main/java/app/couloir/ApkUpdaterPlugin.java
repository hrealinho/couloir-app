package app.couloir;

import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * In-app updates for the sideloaded APK: downloads a new APK and hands it to
 * Android's package installer, which shows its own "Install update?" screen.
 * Android only accepts it if it is signed with the same key as the installed
 * app, so only genuine Couloir builds can be installed this way.
 */
@CapacitorPlugin(name = "ApkUpdater")
public class ApkUpdaterPlugin extends Plugin {

    /**
     * The newest release's tag, read from where github.com redirects
     * ".../releases/latest". Unlike the GitHub API this has no hourly
     * per-address limit (which mobile networks, sharing addresses, often hit).
     */
    @PluginMethod
    public void latestTag(PluginCall call) {
        String repo = call.getString("repo");
        if (repo == null || !repo.matches("[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")) {
            call.reject("repo required");
            return;
        }
        new Thread(() -> {
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL("https://github.com/" + repo + "/releases/latest").openConnection();
                c.setInstanceFollowRedirects(false);
                c.setRequestMethod("HEAD");
                c.setConnectTimeout(12000);
                c.setReadTimeout(12000);
                int code = c.getResponseCode();
                String loc = c.getHeaderField("Location");
                if (code < 300 || code >= 400 || loc == null || !loc.contains("/releases/tag/")) {
                    throw new IOException("No latest release found (HTTP " + code + ")");
                }
                JSObject r = new JSObject();
                r.put("tag", loc.substring(loc.indexOf("/releases/tag/") + "/releases/tag/".length()));
                call.resolve(r);
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : e.toString(), e);
            } finally {
                if (c != null) c.disconnect();
            }
        }).start();
    }

    /** Whether the user has allowed Couloir to install apps (Android 8+). */
    @PluginMethod
    public void canInstall(PluginCall call) {
        boolean allowed = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
            || getContext().getPackageManager().canRequestPackageInstalls();
        JSObject r = new JSObject();
        r.put("allowed", allowed);
        call.resolve(r);
    }

    /** Opens the system screen where the user allows Couloir to install apps. */
    @PluginMethod
    public void openInstallSettings(PluginCall call) {
        Intent i = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !url.startsWith("https://")) {
            call.reject("A https URL is required");
            return;
        }
        new Thread(() -> {
            HttpURLConnection c = null;
            try {
                File out = new File(getContext().getCacheDir(), "couloir-update.apk");
                // follow redirects ourselves (GitHub sends release downloads to another host)
                URL u = new URL(url);
                for (int hops = 0; ; hops++) {
                    c = (HttpURLConnection) u.openConnection();
                    c.setInstanceFollowRedirects(false);
                    c.setConnectTimeout(15000);
                    c.setReadTimeout(30000);
                    int code = c.getResponseCode();
                    if (code >= 300 && code < 400 && hops < 5) {
                        URL next = new URL(u, c.getHeaderField("Location"));
                        c.disconnect();
                        if (!"https".equals(next.getProtocol())) throw new IOException("Refusing non-https redirect");
                        u = next;
                        continue;
                    }
                    if (code != 200) throw new IOException("Download failed (HTTP " + code + ")");
                    break;
                }
                long total = c.getContentLengthLong();
                long done = 0, last = 0;
                try (InputStream in = c.getInputStream(); FileOutputStream fo = new FileOutputStream(out)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        fo.write(buf, 0, n);
                        done += n;
                        long now = System.currentTimeMillis();
                        if (now - last > 250) {
                            last = now;
                            JSObject p = new JSObject();
                            p.put("done", done);
                            p.put("total", total);
                            notifyListeners("progress", p);
                        }
                    }
                }
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", out);
                Intent i = new Intent(Intent.ACTION_VIEW);
                i.setDataAndType(uri, "application/vnd.android.package-archive");
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(i);
                call.resolve();
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : e.toString(), e);
            } finally {
                if (c != null) c.disconnect();
            }
        }).start();
    }
}
