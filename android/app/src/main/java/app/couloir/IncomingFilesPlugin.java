package app.couloir;

import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.OpenableColumns;
import android.util.Base64;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * Files opened with Couloir ("Open with…") or shared to it ("Share → Couloir").
 * Android hands them over as content:// links; this reads them and passes the
 * bytes and the real file name to the web app, which imports them.
 */
@CapacitorPlugin(name = "IncomingFiles")
public class IncomingFilesPlugin extends Plugin {

    private static final long MAX_BYTES = 60L * 1024 * 1024;
    private final List<Uri> pending = new ArrayList<>();

    @Override
    public void load() {
        // the intent that started the app (cold start from a file)
        Intent intent = getActivity().getIntent();
        if (collect(intent)) getActivity().setIntent(new Intent(Intent.ACTION_MAIN)); // don't re-import on restart
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        // app already running: tell the web app there's something to import
        if (collect(intent)) notifyListeners("filesReceived", new JSObject(), true);
    }

    private synchronized boolean collect(Intent intent) {
        if (intent == null || intent.getAction() == null) return false;
        int before = pending.size();
        String action = intent.getAction();
        if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            pending.add(intent.getData());
        } else if (Intent.ACTION_SEND.equals(action)) {
            Uri u = streamExtra(intent);
            if (u != null) pending.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = Build.VERSION.SDK_INT >= 33
                ? intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) pending.addAll(list);
        }
        return pending.size() > before;
    }

    @SuppressWarnings("deprecation")
    private static Uri streamExtra(Intent intent) {
        return Build.VERSION.SDK_INT >= 33
            ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
            : (Uri) intent.getParcelableExtra(Intent.EXTRA_STREAM);
    }

    /** Returns and clears the files waiting to be imported: [{ name, data (base64) }] or [{ name, error }]. */
    @PluginMethod
    public void takePending(PluginCall call) {
        List<Uri> uris;
        synchronized (this) {
            uris = new ArrayList<>(pending);
            pending.clear();
        }
        JSArray files = new JSArray();
        ContentResolver cr = getContext().getContentResolver();
        for (Uri uri : uris) {
            JSObject f = new JSObject();
            f.put("name", displayName(cr, uri));
            try (InputStream in = cr.openInputStream(uri)) {
                if (in == null) throw new IOException("Couldn’t open the file");
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[65536];
                int n;
                long total = 0;
                while ((n = in.read(buf)) > 0) {
                    total += n;
                    if (total > MAX_BYTES) throw new IOException("File is too large (over 60 MB)");
                    out.write(buf, 0, n);
                }
                f.put("data", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
            } catch (Exception e) {
                f.put("error", e.getMessage() != null ? e.getMessage() : e.toString());
            }
            files.put(f);
        }
        JSObject r = new JSObject();
        r.put("files", files);
        call.resolve(r);
    }

    private static String displayName(ContentResolver cr, Uri uri) {
        if ("content".equals(uri.getScheme())) {
            try (Cursor c = cr.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    String name = c.getString(0);
                    if (name != null && !name.isEmpty()) return name;
                }
            } catch (Exception ignored) {
                // fall through
            }
        }
        String last = uri.getLastPathSegment();
        return last != null ? last : "track";
    }
}
