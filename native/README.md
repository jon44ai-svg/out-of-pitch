# Native Android implementation

## Decision: Capacitor shell first, React Native later only if needed
- **Capacitor** wraps the existing Vite PWA unchanged: same Studio/Songs/
  Models/YouTube/Settings, same ONNX Runtime Web (WebGPU/WASM), same OPFS.
  Native gains: real APK/AAB, home-screen icon, share target, filesystem,
  background/foreground service hooks, Play distribution.
- **React Native / Expo** would mean rewriting UI in RN components and
  bridging DSP/ORT through native modules. Better long-term if we want
  ONNX Runtime Android (NNAPI/GPU delegate) + native yt-dlp companion
  embedded, but weeks of work and loses the single codebase.
- **TWA** is just Chrome in a shell (needs assetlinks at domain root).
- **Kotlin + ORT Android** is the max-performance endgame for separation.

## Build (computer or CI, not phone)
```bash
npm i -D @capacitor/cli @capacitor/core @capacitor/android
npm run build
npx cap add android
npx cap sync
npx cap open android   # or: cd android && ./gradlew assembleDebug
```
APK lands in android/app/build/outputs/apk/debug/.
Signing: reuse a stable keystore for every release (updates refused otherwise).

## Native roadmap
1. Capacitor shell APK (this scaffold).
2. Native companion: embed yt-dlp via Chaquopy/Termux intent, or foreground
   service running the Node companion logic ported to Kotlin.
3. ORT Android engine behind the same SeparationEngine contract.
4. iOS: `npx cap add ios` (needs Mac/Xcode or CI mac runner).
