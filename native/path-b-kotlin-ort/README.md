# Path B — Native ORT Android plugin (XNNPACK)
Capacitor plugin `NativeOrt` (Java) + onnxruntime-android 1.20.0, XNNPACK EP
4 threads, ALL_OPT. JS: Capacitor.Plugins.NativeOrt.capabilities().
Next: tensor in/out bridge, model file from OPFS->app storage, foreground
service. Est. inference 2-4x vs 1-thread WASM; no WebGPU readback stalls.
Both paths ship in ONE APK; Settings compute mode picks web/native/companion.
