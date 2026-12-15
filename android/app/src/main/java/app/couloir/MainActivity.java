package app.couloir;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(ApkUpdaterPlugin.class); // in-app updates (before super.onCreate)
        registerPlugin(IncomingFilesPlugin.class); // GPX/FIT opened with or shared to Couloir
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
