import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.couloir',
  appName: 'Couloir',
  webDir: 'dist',
  android: {
    // Keeps background location updates flowing past 5 minutes
    // (see @capacitor-community/background-geolocation README).
    useLegacyBridge: true,
  },
  plugins: {
    SystemBars: {
      initialViewportFitValueHint: 'cover',
    },
  },
};

export default config;
