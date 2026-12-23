# 10x plan — two paths side by side in ONE Capacitor APK
Research: docs/research/10x-alternatives.md (12 alternatives ranked)
- Path A (main): Capacitor + native ORT Android plugin (XNNPACK fp16,
  WebGPU attempt pinned <=1.28.1 with fallback, native FFT) + ORT Web WebGPU
  in WebView. Implemented: NativeOrtPlugin.java, onnxruntime-android dep,
  graphOptimizationLevel=all + provider logging in src/engines/ort.ts.
- Path B (spike): NCNN Vulkan (native/path-b-ncnn-vulkan/).
Honest estimate: 10x is a stack (native threads+FFT+fp16+GPU), plausible
MDX 25-45 -> 2.5-4.5min; Spleeter promise 4-7x. A/B timed on-device.
