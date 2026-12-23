import type { CapacitorConfig } from "@capacitor/cli";

/**
 * Native Android (and iOS) shell via Capacitor: reuses 100% of the PWA
 * (Vite build in dist/) inside a native WebView, with native plugins for
 * filesystem/share/background tasks. See native/README.md.
 * React Native was evaluated and rejected for v1: it would require
 * rewriting the UI + DSP glue in RN and bridging ORT, for no gain while
 * the web build already runs WebGPU/WASM on-device.
 */
const config: CapacitorConfig = {
  appId: "com.jon.outofpitch",
  appName: "out-of-pitch",
  webDir: "dist",
  server: { androidScheme: "https" },
  android: { allowMixedContent: true }, // localhost companion over http
};

export default config;
