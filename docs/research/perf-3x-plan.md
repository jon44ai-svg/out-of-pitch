# Why step 4 (separation) is slow + a 3×-faster plan with heaviness tiers

Date: 2026-12-23. Scope: out-of-pitch PWA separation ("step 4") on Jon's
realme 11 Pro+ 5G (Dimensity 7050: 2× Cortex-A78 @2.6 GHz + 6× Cortex-A55
@2.0 GHz, Mali-G68 MC4, 12 GB RAM), where it uses ~90% of compute and makes
the phone hard to use. All phone numbers below are **estimates** unless
marked measured; VM measurements are from `docs/PERFORMANCE.md` /
`npm run bench` (4 vCPU AMD EPYC, Node 24).

## TL;DR diagnosis

It is not one bottleneck, it is three stacked ones:

1. **Everything runs on the main thread.** STFT/iSTFT/masking/crossfade are
   synchronous JS loops in `src/engines/{spleeter,mdx}.ts` +
   `src/audio/stft.ts`, driven from `App.runSeparation` in
   `src/ui/app.ts`. The only awaits are the ORT `session.run()` calls.
   Between inferences the UI thread is pinned at 100% for seconds at a
   time: taps, scrolling, and even the progress text starve. That is the
   "90% of my compute / can't use the phone" feeling — the 2 big A78 cores
   do JS DSP + WASM/GPU dispatch while the browser compositor fights for
   the same cores.
2. **MDX's DSP is Bluestein FFT in Float64 JS.** MDX needs n_fft=7680
   (not a power of two), so every frame does a Bluestein convolution:
   3 radix-2 FFTs of size 16384, in `Float64Array`, with fresh allocations
   per frame (`new Float64Array(m)` ×2 per Bluestein call, per-frame
   `re`/`im`, Hann window recomputed on every `stft()`/`istft()` call).
   Measured on the VM: MDX segment DSP RTF **0.306** vs Spleeter **0.035**
   — 9× more DSP per second of audio, before any inference. Scaled to
   phone JS (est. 2–4× slower than the VM), MDX DSP alone is est.
   RTF ~0.9–1.2 on the phone: realtime-or-slower just transforming,
   then inference on top. Spleeter (n_fft=4096, radix-2) does not have
   this problem.
3. **Inference is serialized and possibly not where we think.**
   `src/engines/ort.ts` queues every `session.run()` through one promise
   chain (needed after bug #5, "Session already started"), so Spleeter's
   2–4 stem models run strictly one after another. Providers are
   `["webgpu","wasm"]` when `navigator.gpu` exists — Jon's phone reports
   WebGPU available — but: inputs/outputs are float32 tensors copied
   CPU→GPU→CPU per segment (Spleeter magnitude tensor is 2×512×1024
   floats = 4 MiB each way; MDX input 4×3072×256 = 12 MiB), no IO
   binding, no graph-optimization options set, and any op the WebGPU EP
   doesn't support silently partitions back to CPU. If WebGPU session
   creation fails, it falls back to WASM — which on GitHub Pages is
   **single-threaded** (no COOP/COEP → no SharedArrayBuffer →
   `capabilities.ts` sets `wasmThreads = 1`). We currently don't log
   which provider actually ran, so "WebGPU available" in Settings does
   not prove WebGPU executed the graph. **First instrumentation task:
   log the actual EP + per-segment DSP vs inference ms.**

### Segment math (why overlap and segment count matter)

| Engine | Segment | Step (1 s overlap) | Segments / 4 min song | Overlap waste |
|---|---|---|---|---|
| Spleeter | 512×1024 = 524,288 samples ≈ 11.9 s | ≈10.9 s | ~23 | ~8% |
| MDX | 256×1024 = 262,144 samples ≈ 5.9 s | ≈4.9 s | ~49 | ~20% |

MDX pays its expensive Bluestein DSP **49 times** for a 4-minute song,
and 20% of that work is re-processing the 1 s crossfade overlap.
Segment sizes are fixed by the model input shapes (Spleeter
[2,1,512,1024], MDX [1,4,3072,256]) — we cannot enlarge them — but
overlap is our choice (`overlapSamples = 44100` in `engine.ts`).

### Other costs found in the code

- **Redundant iSTFTs.** MDX computes iSTFT for vocals *and*
  accompaniment (4 iSTFTs/segment incl. stereo); accompaniment is
  defined as mix − vocals, so it can be derived in the time domain,
  deleting 2 of 4 iSTFTs. Same trick for Spleeter's last stem
  (masks sum to 1 by construction): 2-stem saves 1 of 2 stem iSTFTs.
- **Mask/mean-mask loops** in Spleeter iterate the full 1M-element
  magnitude array several times per segment in JS, plus a
  2×512×1024 mean-mask reduction — all main-thread, all Float64-ish
  JS number math.
- **Allocations/GC:** per-frame arrays in `stft`/`istft`, per-segment
  `slice()` copies, full-song output buffers per stem + weight array.
  On a phone this adds GC pauses on the same pinned thread.
- **No yielding, no duty cycle, no visibility/battery awareness.**
  Nothing ever gives the phone a breather between segments; thermal
  throttling then makes later segments slower than early ones
  (consistent with Jon's earlier phone-wide cap observation).
- **fp16 weights, float32 compute path.** Models are fp16 ONNX, but we
  feed float32 tensors; on Mali-G68 the win depends on ORT WebGPU
  actually using fp16 shaders — unverified. Worth an A/B, not assumed.

## The 3× plan (ordered by payoff ÷ effort)

Estimates are for MDX on the phone unless stated; Spleeter is already
usable (est. 4–8 min/4-min song phone browser) and gets faster too.

1. **Move separation into a Web Worker** (DSP + ORT in the worker,
   PCM transferred as transferable ArrayBuffers, progress via
   postMessage). Speed: ~1× wall-clock, but **responsiveness 10×** —
   UI thread free, phone usable. This is the prerequisite for every
   heaviness control below. Effort: medium (engine code is already
   DOM-free; ModelStore/OPFS access moves or model bytes get posted in).
2. **Kill redundant iSTFTs** (residual derivation above).
   Est. MDX DSP −25–35%, Spleeter DSP −20–30%. Effort: small.
   Quality: bit-identical in exact arithmetic; float rounding only.
3. **FFT fast path:** cache Hann windows + twiddle tables, reuse
   scratch buffers, Float32 radix-2, and a WASM FFT (pffft/kissfft,
   ~30–60 kB) for Bluestein sizes. Target MDX DSP RTF 0.306 → <0.05
   on VM (est. 4–6× DSP speedup); on phone that removes the
   realtime-or-slower DSP floor. Effort: medium. This is the single
   biggest MDX wall-clock lever.
4. **Overlap 1.0 s → 0.5 s (Balanced) / 0.25 s (Eco).**
   MDX segments 49 → ~44 / ~42 per 4 min (est. −10% / −15% total work);
   Spleeter −4% / −6%. Quality: crossfade seams slightly more audible
   on sustained notes; 0.5 s is the usual UVR-style compromise.
   Effort: trivial (one constant per tier).
5. **coi-serviceworker** → cross-origin isolation on GitHub Pages →
   WASM threads 1 → up to 4. Only matters if/when WASM EP runs
   (fallback or Eco-CPU mode): est. up to ~3× inference there.
   Effort: small-medium (SW shim + reload dance; test install flow).
6. **ORT session options + provider logging:** `graphOptimizationLevel:
   "all"`, try `preferredOutputLocation`/IO binding on WebGPU to cut
   tensor copies, log actual EP and per-segment timings to the export
   log. Est. 10–30% if copies/partitioning are the hidden cost;
   mainly it tells us the truth. Effort: small.
7. **Model choice as a speed tier** (already true, make it explicit):
   Spleeter 2-stem is est. 4–6× faster end-to-end than MDX on the
   phone at lower quality (~11 kHz ceiling). Eco mode should default
   to it; MDX is Balanced/Max. Companion inference remains the
   "Max quality, phone idle" escape hatch (est. MDX 4–8 min on PC).

Combined estimate (worker + residual iSTFT + WASM FFT + 0.5 s overlap):
MDX phone-browser 25–45 min → **est. 6–12 min** for a 4-min song
(≈3×, DSP-bound portion ~5×), Spleeter 4–8 min → **est. 2–4 min**,
with a responsive UI throughout. These are estimates to verify with
the per-segment timing log from step 6, on-device, plugged in + cooled.

## Heaviness tiers (user chooses how hard the phone works)

| | Eco | Balanced (default) | Max |
|---|---|---|---|
| Model | Spleeter 2-stem | MDX or Spleeter 4-stem | MDX (+ companion if available) |
| Overlap | 0.25 s | 0.5 s | 1.0 s |
| Where | Worker, WASM 1–2 threads | Worker, WebGPU | Worker, WebGPU, no throttling |
| Duty cycle | ~50%: sleep ≈ segment time between segments; pause when tab hidden / battery <20% & unplugged | ~80%: short yield (scheduler.yield / 16 ms) between segments | 100% |
| UI | Fully usable, other apps fine | Usable, slight warmth | Phone is a furnace; warn |
| Est. 4-min song | Spleeter est. 6–10 min wall, ~half the heat | MDX est. 8–14 min | MDX est. 6–12 min |
| Quality | Lowest (Spleeter ceiling, short crossfade) | Near-current | Current best |

Implementation notes: duty cycle = after each segment, sleep
`segmentMs × (1−duty)/duty` in the worker; cap WASM threads per tier;
Eco also skips the mean-mask >11 kHz extension loop if profiling
shows it matters. A "keep phone usable" toggle maps to Eco duty
cycle regardless of model.

## Resource usage display (CPU/RAM/GPU/disk) — what's actually possible

Browsers do **not** expose real CPU%, GPU%, or per-process RAM to web
pages. Honest approximations we can show live during separation:

- **Compute load (proxy):** per-segment DSP ms vs inference ms vs
  sleep ms → duty-cycle % bar; long-task count via PerformanceObserver.
- **RAM:** `performance.memory.usedJSHeapSize` (Chrome-only,
  quantized) and/or `performance.measureUserAgentSpecificMemory()`
  (needs cross-origin isolation — another coi-serviceworker win).
  Label as JS heap, not device RAM.
- **GPU:** no utilization API; show provider actually used
  (WebGPU/WASM), inference ms/segment, and tensor MiB moved.
- **Disk/storage:** `navigator.storage.estimate()` (already in
  Settings) + model/song bytes in OPFS.
- **Device:** `hardwareConcurrency`, battery level/charging
  (`navigator.getBattery`, Chrome), thermal state is not exposed —
  infer throttling from segment-time drift and say so.

## Verification plan

1. Add per-segment timing (DSP/inference/sleep, EP used) to status +
   export log; bench Spleeter + MDX on Jon's phone, plugged in,
   cooled, one song, before/after each lever.
2. Perf tests: residual-iSTFT equivalence (max abs diff), WASM FFT vs
   Bluestein reference, overlap-tier segment counts.
3. Regression: worker separation completes + cancels; Eco duty cycle
   actually sleeps (timing test with fake timers where possible).
