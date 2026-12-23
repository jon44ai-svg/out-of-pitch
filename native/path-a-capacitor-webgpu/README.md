# Path A — Capacitor APK + ORT Web WebGPU (GPU in WebView)
Same PWA in native shell; separation via onnxruntime-web WebGPU EP on
Mali-G68, WASM fallback. Installable APK via CI (.github/workflows/android.yml).
Speed levers: WebGPU EP, graphOptimizationLevel=all, SCNet int8 (small),
heaviness tiers, worker (planned). Est. vs MDX WASM main-thread: 3-10x.
