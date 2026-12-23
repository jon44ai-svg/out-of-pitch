# 10× faster + GPU + installable APK — 12 alternatives ranked

Date: 2026-12-23. Target: Jon's realme 11 Pro+ (Dimensity 7050: 2×A78@2.6 +
6×A55@2.0, **Mali-G68 MC4 @900 MHz ≈ 461 GFLOPS FP16 peak**, APU 550 NPU
~4.5 TOPS, 12 GB, LPDDR4X ~17 GB/s). Current: PWA, ORT Web WebGPU→WASM
(1-thread WASM on GitHub Pages), JS DSP on main thread.
Baselines (est., `docs/PERFORMANCE.md`): 4-min song phone browser
**Spleeter 4–8 min, MDX 25–45 min**, SCNet eco 4–10 min.
**10× therefore means Spleeter ~25–50 s, MDX ~2.5–4.5 min.** All speedups
below are estimates vs that baseline, not measurements on Jon's phone.

## Honest physics first (why "GPU = 10×" is not automatic)

- Mali-G68 MC4 is a *small* GPU: ~461 GFLOPS FP16 peak, shared LPDDR4X.
  The 2×A78+6×A55 CPU with NEON dotprod/fp16 is maybe 50–120 GFLOPS
  effective. Peak ratio ~4–9×, sustained/realised typically **1.5–3×**
  for conv nets, and mobile Vulkan frequently *loses* to CPU on small
  models (dispatch + copy overhead; e.g. NCNN YOLO CPU 21 ms vs Vulkan
  54.5 ms on Adreno 640; sherpa-ncnn Vulkan RTF >1.0 vs CPU 0.4).
- Our segments are large (Spleeter tensor 2×512×1024, MDX 4×3072×256),
  which helps GPU utilisation vs tiny vision models — GPU is worth
  trying, but budget **2–4× from GPU alone**, not 10×.
- The other multipliers stack: native multi-thread (vs 1-thread WASM)
  ~3–4×, native FFT/DSP (kills MDX Bluestein JS, RTF ~0.9–1.2 → <0.05)
  ~2× on MDX end-to-end, fp16/int8 ~1.5–2×, less overlap (eco) ~1.1×,
  residual-stem trick, no main-thread/GC stalls. **10× is reachable
  only as a stack, and mostly on MDX** (worst baseline). Spleeter 10×
  (~30 s/song) is the stretch goal; 4–7× is the realistic commit.
- **ORT WebGPU EP ≥1.29 device-loses on Mali** (Dawn maximal-reconvergence
  hang, `VK_ERROR_DEVICE_LOST`, minutes-long freeze on older Mali);
  1.28.1 works. Pin ORT ≤1.28.1 for WebGPU-on-Mali or verify fix.
- **NNAPI is deprecated (Android 15)** and MediaTek APU access via NNAPI
  is partitioning-prone; don't build on it. APU 550 (4.5 TOPS int8) is
  only reachable practically via NNAPI/LiteRT NPU — treat as bonus probe,
  not plan.
- Models: Spleeter/MDX are conv UNets (GPU-friendly). SCNet has
  dual-path LSTM (GPU delegates/converters often partition it to CPU).

## Ranked table

Speedup = est. end-to-end vs phone-browser baseline, same model.
Effort = focused dev days to a testable APK on Jon's phone.

| # | Alternative | GPU path on Mali-G68 | Est. speedup | APK | Reuse | License | Effort |
|---|---|---|---|---|---|---|---|
| 1 | **Capacitor APK + native ORT Android plugin** (XNNPACK fp16 + WebGPU EP pinned, native FFT) | Dawn/Vulkan WebGPU EP + XNNPACK CPU fallback | **5–10× MDX, 3–6× Spleeter** | ✅ shell exists (v0.6) | 100% UI, ONNX models unchanged | MIT/Apache (Capacitor MIT, ORT MIT) | 3–6 d |
| 2 | **Kotlin + ORT Android** (same engine, native UI) | same as #1 | same as #1 | ✅ | 0% UI, models unchanged | MIT | 15–30 d |
| 3 | **NCNN Vulkan** (PNNX convert Spleeter/MDX, JNI in Capacitor/Kotlin shell) | Vulkan fp16, Mali-tuned kernels | 3–8× if conversion clean; risk LSTM/ops | ✅ tiny (~2–5 MB lib) | UI if in Capacitor; models converted | BSD-3 | 5–10 d spike |
| 4 | **MNN OpenCL/Vulkan** (Alibaba, Mali/Adreno deep-tuned) | OpenCL preferred on Mali, fp16 | 3–8×, similar risk | ✅ ~0.4 MB/back-end .so | UI if in Capacitor; ONNX→MNN convert (74 ONNX ops) | Apache-2.0 | 5–10 d |
| 5 | **LiteRT (TFLite) GPU** CompiledModel ML Drift | OpenCL on Mali, fp16 | 2–6× if graph delegates fully | ✅ | ONNX→TFLite conversion is the pain | Apache-2.0 | 7–14 d |
| 6 | **ExecuTorch** Vulkan delegate + XNNPACK | Vulkan GLSL, fp16; op coverage growing, partitioning risk | 2–6× | ✅ `executorch-android-vulkan` AAR | Needs PyTorch source models, export .pte | BSD-3 | 7–14 d |
| 7 | **Flutter + ORT** (`flutter_ort_plugin`, providers build) | WebGPU/NNAPI/XNNPACK via ORT | same engine as #1: 5–10× MDX | ✅ | 0% UI (Dart rewrite) | MIT/BSD | 10–20 d |
| 8 | **React Native + onnxruntime-react-native** | XNNPACK/NNAPI, **no WebGPU** | 3–7× (CPU-only native) | ✅ dev build req. | DSP TS only, UI rewrite | MIT | 10–20 d |
| 9 | **Optimised PWA** (worker + coi multi-thread WASM + WASM FFT + WebGPU kernels) | WebGPU in Chrome (Mali hang risk ≥ORT1.29) | 3–6× | ❌ WebAPK only, no bg service | 100% | MIT | 3–5 d |
| 10 | **sherpa-onnx** Android AAR | ❌ GPU=Cuda only; Android CPU/NNAPI/XNNPACK | 2–4× (it's ORT wrapper, speech-shaped APIs) | ✅ | Wrong abstraction for stems | Apache-2.0 | 5–8 d |
| 11 | **Termux native companion** (audio-separator, torch 2.15/ORT 1.32 Termux pkgs) | ❌ CPU only (no Vulkan torch) | 2–5× vs browser, already partly built | ❌ not an APK, fragile deps | Companion exists | MIT etc. | 1–3 d to finish |
| 12 | **Chaquopy embedded torch** | ❌ CPU, torch frozen 1.8.1/cp38 since 2021, current Chaquopy dropped py3.8 | ≤1×, huge APK | ⚠️ hundreds MB | Python reuse only | Chaquopy paid license for distribution | — reject |

## Per-alternative notes

1. **Capacitor + native ORT plugin — RECOMMENDED A.** Already have the
   Capacitor shell + CI APK workflow (v0.6.0). Add one plugin:
   `onnxruntime-android` providers build, EP order WebGPU(pinned
   ≤1.28.1)→XNNPACK(fp16, 4 threads)→CPU, foreground service, native
   STFT/iSTFT (pffft/kissfft JNI or ORT graph-side FFT) so MDX Bluestein
   JS dies. Models/catalog/UI untouched; heaviness = threads/duty-cycle.
   This is the only option that is simultaneously APK + GPU + reuse.
2. **Kotlin + ORT.** Identical inference ceiling to #1, weeks of UI
   rewrite for zero speed gain. Only if Jon wants native UI for its own sake.
3. **NCNN Vulkan — RECOMMENDED B (spike).** Tencent NCNN, BSD-3, tiny,
   mature Vulkan fp16. Convert Spleeter first (pure conv UNet) via PNNX;
   MDX second; SCNet LSTM likely partitions — skip initially. Genuinely
   different GPU stack from Dawn, so it hedges the Mali WebGPU hang.
   Risk: conversion op gaps, accuracy drift fp16 — validate SDR vs ORT.
4. **MNN.** Alibaba, Apache-2.0, OpenCL+Vulkan+GL, explicitly deep-tuned
   for Mali/Adreno, ~400 KB per backend .so. Very close to NCNN; pick
   NCNN for conversion tooling (PNNX) or MNN if NCNN conversion fails.
   Don't do both.
5. **LiteRT.** ML Drift OpenCL on Mali is real and Google-maintained,
   but ONNX→TFLite conversion of UNet+LSTM-ish graphs is the project;
   fp16 numerics on Mali need per-model validation. NNAPI path deprecated.
6. **ExecuTorch.** Vulkan delegate + XNNPACK, AAR exists, but requires
   PyTorch-native model definitions/export; our assets are ONNX.
   Partitioning (unsupported ops → CPU) can erase gains. Future option
   if we adopt Demucs/SCNet from PyTorch source.
7. **Flutter + ORT.** Same ORT engine as #1, full Dart UI rewrite.
   No advantage over Capacitor here.
8. **RN + ORT.** No WebGPU EP → CPU/XNNPACK only; UI rewrite. Dominated by #1.
9. **Optimised PWA.** Worker + coi-serviceworker multi-thread WASM +
   WASM FFT is cheap and helps every user, do it anyway — but no true
   APK, no foreground service, Chrome WebGPU/Mali risk remains.
10. **sherpa-onnx.** Excellent for ASR/TTS; for stem separation it's an
    ORT wrapper with speech APIs and no Android GPU. No benefit over #1.
11. **Termux companion.** Already the fallback; CPU torch/ORT native
    threads beat browser, but not installable as APK and dep-fragile
    (llvmlite/soxr/onnx-weekly saga). Keep as companion, not product.
12. **Chaquopy.** Reject: torch 1.8.1/cp38 frozen since 2021, current
    Chaquopy dropped Python 3.8, paid distribution license, huge APK.

## Recommendation: implement A + B side by side

Both inside the **same Capacitor APK**, behind the existing
`SeparationEngine` contract, selectable per model/heaviness, A/B timed
on-device with per-segment DSP/infer/EP logging:

- **A (main): Capacitor + native ORT Android** — XNNPACK fp16 baseline
  guaranteed, WebGPU EP (pinned) as GPU attempt with automatic fallback
  on device-lost/first-run failure, native FFT. Expected: MDX
  25–45 → **~3–6 min**, Spleeter 4–8 → **~1–2 min** (est.).
- **B (spike): NCNN Vulkan** for Spleeter (then MDX) — if Vulkan fp16
  beats ORT WebGPU/XNNPACK on the G68, it becomes the GPU engine;
  if conversion/accuracy fails, drop it with days, not weeks, lost.
  Expected if it works: Spleeter **~40–90 s**, MDX **~3–5 min** (est.).

Plus the free stack regardless: Web Worker, eco overlap, residual stem,
fp16 models, per-segment timing/EP log (verify GPU actually ran).

**10× verdict:** plausible for MDX (25–45 → 2.5–4.5 min) via A+B stack;
Spleeter 10× (~30 s) is possible only if NCNN/WebGPU fp16 sustains
near-peak on G68 — promise 4–7×, measure, then claim.

## Sources
- ORT WebGPU EP (Dawn/Vulkan Android): https://onnxruntime.ai/docs/execution-providers/WebGPU-ExecutionProvider.html
- ORT ≥1.29 Mali device-lost: https://www.goodfirstissue.org/microsoft/onnxruntime/issues/34104
- Flutter ORT providers/WebGPU: https://pub.dev/packages/flutter_ort_plugin
- NCNN Vulkan slower-on-small-models evidence: https://huggingface.co/tahadhiab/shelf-pulse-ai , https://github.com/risorseartificiali/anti-vocale/blob/HEAD/docs/scout-reports/2026-04-29-gpu-vulkan-investigation.md
- MNN Mali/OpenCL tuning, size: https://raw.githubusercontent.com/mrT23/MNN/master/README.md
- ExecuTorch Vulkan: https://docs.pytorch.org/executorch/main/_sources/backends/vulkan/vulkan-overview.md.txt
- LiteRT GPU/ML Drift, NNAPI deprecated: https://theja-vanka.github.io/blogs/posts/deployment/litert/litert-engineers/
- sherpa-onnx Android GPU absent: https://github.com/risorseartificiali/anti-vocale/blob/HEAD/docs/scout-reports/2026-04-29-gpu-vulkan-investigation.md
- Dimensity 7050 / Mali-G68 / APU 550 specs: https://hmc-tech.com/cpus/mediatek-dimensity-7050
- Chaquopy torch frozen: https://github.com/calebhk98/phonetts/blob/HEAD/docs/research/chaquopy-torch-buildtime-2026-07.md
