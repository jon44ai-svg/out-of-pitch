# Native Android for out-of-pitch — options, recommendation, migration

Date: 2026-12-23. Context: Vite+TS PWA v0.5.2 (~2,200 LOC core: UI 1,190,
DSP/engines ~800, companion 204), ONNX Runtime Web (WebGPU→WASM), OPFS model/song
storage, localhost yt-dlp companion. Phone: realme 11 Pro+ (Dimensity 7050,
Mali-G68, 12 GB). Jon builds on-phone via Termux/eDroid and via GitHub Actions;
he wants one final build, minimal permissions, exportable logs.

## TL;DR recommendation

**Capacitor first (days), native ORT + embedded yt-dlp as Capacitor plugins
second (1–2 weeks). React Native/Expo only if a true native UI rewrite is the
goal — it reuses the DSP but throws away the entire UI.** TWA/GeckoView solve
"icon on home screen", not performance or the companion problem, so they don't
justify themselves over the current WebAPK install.

Why: out-of-pitch's pain points are (1) separation speed / phone hogging,
(2) companion friction (Termux script, update loops), (3) installability.
Only a native shell with native plugins fixes 1+2. Capacitor keeps 100% of the
existing TS UI/DSP and lets us add exactly two native plugins:
`onnxruntime-android` inference and embedded yt-dlp (youtubedl-android).
RN would give the same native inference but costs a full UI rewrite
(1,190-line `app.ts` + CSS → RN components, no DOM/Web Audio/MediaRecorder).

## Options compared

| | Capacitor | React Native / Expo | TWA (Bubblewrap) | GeckoView wrapper | Kotlin + ORT Android |
|---|---|---|---|---|---|
| UI reuse | 100% (WebView, bundled dist) | 0% UI, DSP TS reusable in Hermes | 100% (live site in Chrome) | 100% (bundled/live in Gecko) | 0% |
| DSP reuse (STFT/pitch) | 100% as-is | ~90% (pure TS, Hermes) | 100% | 100% | rewrite in Kotlin/JNI |
| Inference | ORT Web in WebView **or native plugin** | onnxruntime-react-native (JSI, CPU/XNNPACK/NNAPI/CoreML, no WebGPU) | ORT Web only | ORT Web only (Firefox WebGPU immature) | ORT Android direct (CPU/XNNPACK/NNAPI/WebGPU-Dawn in providers build) |
| Embedded yt-dlp | yes, native plugin (youtubedl-android/Chaquopy) | yes, native module (same libs) | no | no (still needs companion) | yes, native |
| Background work | foreground service via plugin | foreground service via module | no | limited | full control |
| APK size (est.) | ~4–8 MB shell + plugins; +ORT ~15–30 MB/ABI, +yt-dlp/Python ~30–50 MB → **~60–90 MB** arm64 | ~16–28 MB base + same ORT/yt-dlp → **~75–110 MB** | ~1–3 MB | ~50 MB/ABI engine alone → **~55 MB+** before plugins | smallest shell; same ORT/yt-dlp cost → **~55–85 MB** |
| iOS reuse | same web code, WKWebView; native plugins need Swift twins (ORT iOS/CoreML; yt-dlp **not** embeddable — App Store + no Python subprocess story) | best iOS story (same RN UI, CoreML EP) | none | none | none (KMP could share logic, not UI) |
| Build | Gradle in CI; on-phone via eDroid/Termux possible but slow | EAS cloud or Gradle; Expo Go can't load native ORT — dev build required | Bubblewrap in CI, trivial | Gradle + Mozilla maven | Gradle in CI |
| Effort to first APK | **0.5–1 day** | 1–2 weeks (UI rewrite) | 1–2 h (+ assetlinks blocker, below) | 1 day | 3–6 weeks |

Size/perf figures are estimates from cited sources, not measurements on Jon's
phone. Capacitor starter APK ~3.2 MB vs RN shipping Hermes+libreactnative
~11 MB/ABI before app code; typical base AABs: TWA 1–3 MB, Capacitor 3–8 MB,
Expo 16–28 MB.

## The two native wins (available to Capacitor, RN, and Kotlin alike)

### 1. Native ONNX Runtime instead of ORT Web
- Android EPs: CPU (MLAS, KleidiAI fp16 on Arm64), XNNPACK, NNAPI (deprecated
  in Android 15 — don't build on it), WebGPU via Dawn in the "providers"
  build. ORT guidance: quantized → CPU EP first; fp16 → XNNPACK; NNAPI/CoreML
  only if measured faster, partitioning can make it slower.
- Expected gain vs today (1-thread WASM on GitHub Pages, JS Bluestein DSP):
  multi-threaded native inference + no WASM overhead. Estimate: Spleeter
  segment inference 2–4× faster; MDX similar, but DSP (STFT) stays JS unless
  moved native — worker + WASM FFT plan (perf-3x-plan.md) still applies
  inside the WebView. Combined with eco/balanced/max duty-cycle in a
  foreground service, separation can run with screen off / app backgrounded —
  impossible in the PWA.
- `onnxruntime-react-native` proves the JSI path (CPU/XNNPACK/NNAPI/CoreML,
  Expo config plugin needed, no Expo Go). A Capacitor plugin wrapping
  `onnxruntime-android` is the same native library with a thinner bridge:
  pass model path + Float32Array segment, get stems back. Keep the existing
  `SeparationEngine` contract; add `NativeOrtEngine` beside Spleeter/MDX web
  engines, chosen when `Capacitor.isNativePlatform()`.

### 2. Embedded yt-dlp — companion disappears on Android
- Proven pattern: **youtubedl-android** (yausername) bundles CPython + yt-dlp
  as native libs; used by Seal/YTDLnis. `updateYoutubeDL()` refreshes yt-dlp
  at runtime without an app update — critical given YouTube churn.
  Chaquopy is the alternative (pip at build time, no runtime yt-dlp update,
  ffmpeg merging pain). NewPipeExtractor (Kotlin, GPL-3.0) is a lighter
  fallback extractor.
- This kills the Termux script, localhost, mixed-content and
  companion-too-old class of bugs on Android. Search/autocomplete/formats/
  chunked download become direct plugin calls with the same JSON shapes the
  companion returns today — UI unchanged.
- Caveats: +30–50 MB APK, Python startup ~0.5–2 s per invocation (est.),
  curl_cffi TLS impersonation broken on Android, JS-runtime (QuickJS) needs
  for n-sig solving are evolving — budget a spike. Play Store: YouTube
  downloading apps get rejected; distribute via GitHub releases/eDroid
  (Jon's existing channel), not Play.

## Why not the others

- **React Native/Expo:** best long-term native UI + iOS reuse, and
  onnxruntime-react-native is real. But out-of-pitch UI is DOM/CSS/Web Audio/
  MediaRecorder/canvas — all rewritten; Web Audio graph, OPFS, service
  worker replaced by expo-av/file-system equivalents. Estimate 1–2 weeks to
  parity, then two UIs to maintain (PWA + RN) or kill the PWA. Worth it only
  if Jon wants a store-grade native feel / iOS app. Note mc-mobile already
  has an undecided Expo question — don't open a second RN front casually.
- **TWA:** 1–3 MB, Chrome engine, but it's just the live PWA: no native ORT,
  no embedded yt-dlp, no background. Plus the known blocker: assetlinks.json
  must be at domain root `jon44ai-svg.github.io/.well-known/`, not under
  `/out-of-pitch/` — needs a user-site repo or custom domain, else URL bar
  shows. WebAPK install already covers most of this value.
- **GeckoView:** ~50 MB/ABI engine, Firefox WebGPU/ORT-Web path weaker than
  Chrome's, still no native plugins story as clean as Capacitor. Only wins
  if Firefox-engine fidelity is itself the goal. It isn't.
- **Kotlin + ORT Android (full native):** best perf/control (Compose UI,
  foreground service, Media3 pitch via Sonic like the Grayjay fork, native
  FFT). Also 3–6 weeks, zero reuse, second codebase forever. The Grayjay
  fork already proves Jon's Kotlin path — but duplicating out-of-pitch there
  splits effort. Revisit if Capacitor WebView DSP becomes the bottleneck
  after native inference lands.

## Migration plan (Capacitor path)

1. **Shell (0.5–1 day):** `npm i @capacitor/core @capacitor/android`, wrap
   existing `dist/`, app id `com.jon.outofpitch`, icons/splash from PWA
   assets, GitHub Actions job building signed APK (reuse eDroid signing
   discipline: one keystore, versioned filenames). Verify: install, OPFS →
   WebView storage persistence, WebGPU in System WebView on Mali-G68
   (fallback WASM), file upload/share intents.
2. **Storage/files (1–2 days):** models/songs via Capacitor Filesystem
   (app-private dir) behind existing ModelStore/AudioLibrary interfaces;
   export via share sheet instead of downloadBlob; MP3/M4A/Opus via native
   MediaCodec plugin later if MediaRecorder-in-WebView disappoints.
3. **Native ORT plugin (3–5 days):** Kotlin plugin, `onnxruntime-android`
   providers build, session cache, segment in/out as typed arrays,
   XNNPACK vs CPU vs WebGPU-Dawn A/B on Jon's phone, heaviness duty-cycle +
   foreground service with progress notification. Gate: MDX 4-min song
   measurably faster than PWA + UI responsive + screen-off completion.
4. **Embedded yt-dlp plugin (3–5 days incl. spike):** youtubedl-android,
   runtime yt-dlp update, search/suggest/formats/download returning
   companion-identical JSON; companion code path kept for web/iPhone.
   Gate: Alan Walker search → 251 download on phone, no Termux.
5. **Release (1 day):** GitHub release APK + eDroid listing, in-app update
   check, log export via share sheet (same selectable sections).

Total estimate: **~2 weeks part-time agent work**, first installable APK in
under a day, each step independently shippable and reversible (PWA stays
live throughout). iOS: Capacitor shell reuses UI; native ORT via CoreML EP
possible; embedded yt-dlp not viable — iPhone keeps upload/companion story.

## Risks / verify on device
- System WebView WebGPU on realme/Mali-G68 (ORT Web path in shell).
- ORT Android providers-build size + 16 KB page alignment (Android 15+).
- youtubedl-android maintenance + QuickJS/n-sig requirements.
- Foreground-service permissions (minimal-permissions rule: INTERNET +
  FOREGROUND_SERVICE + POST_NOTIFICATIONS only).
- Signing key custody, same lesson as eDroid/Grayjay.

## Sources
- ORT mobile deployment / EP guidance: https://onnxruntime.ai/docs/tutorials/mobile/
- onnxruntime-react-native in Expo (config plugin, no Expo Go): https://www.islandandpine.com/blog/onnx-expo-react-native-cnn-ai
- RN transformers / EP names (nnapi/xnnpack/coreml/qnn): https://github.com/vikashloomba/react-native-transformers/blob/HEAD/README.md
- Capacitor vs RN size/perf: https://www.webcodingcenter.com/capacitor/capacitor-compared-with-cordova-react-native-flutter-an--performance-and-app-size.html ; https://gootester.com/compare/webview-capacitor-twa-vs-expo-flutter-play-review
- yt-dlp on Android (youtubedl-android vs Chaquopy): https://github.com/anassaeneroi/catacomb/blob/HEAD/docs/superpowers/specs/q1-yt-dlp-android-report.md
- TWA/Bubblewrap + assetlinks: https://freewebtoapp.com/guide-pwa-to-apk-bubblewrap-step-by-step
- GeckoView size: https://github.com/daddoon/xamarin.android.geckoview/
