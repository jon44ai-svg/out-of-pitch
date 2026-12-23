# Performance: measured here, estimated for Jon's phone vs computer

Date: 2026-12-23. RTF = processing time / audio duration (lower is faster;
RTF 0.5 = a 4-minute song in 2 minutes).

## Measured (this VM: 4 vCPU AMD EPYC, Node 24, `npm run bench`)

| Work | Time | RTF |
|---|---|---|
| Spleeter segment DSP (STFT+iSTFT, 11.9 s segment, no model) | 418 ms | 0.035 |
| MDX segment DSP (STFT+iSTFT, 5.9 s segment, no model) | 1822 ms | 0.306 |
| SCNet segment DSP (pack STFT + unpack iSTFT x4, 11 s segment, no model) | 770 ms | 0.070 |
| SCNet inference, 1 segment (ONNX Runtime CPU spike, this VM, warm) | 9.94 s / 11 s segment | 3.6 at step 0.25 |
| Pitch shift +7 st, 10 s stereo (phase vocoder) | 662 ms | 0.066 |
| Catalog CSV parse+search, 1000 models | 6 ms | — |
| Spleeter inference, both models (ONNX Runtime CPU spike, Phase D) | 0.89 s / 11.9 s | 0.075 |

Notes: MDX DSP is expensive because n_fft=7680 needs Bluestein FFTs in JS.
The perf tests assert budgets and print this table on every run; CI catches
order-of-magnitude regressions.

## Estimated: 4-minute song, end to end

Estimates, not measurements — inference scaling from the Phase D research
(Spleeter phone RTF ~0.4–0.7 native 4-thread; MDX desktop ~0.45–0.71×
realtime, phone 2–5× slower than realtime native), DSP scaled 2–4× from the
VM numbers for phone JS. Browser reality check: GitHub Pages cannot set
COOP/COEP headers, so WASM inference is **single-threaded** there unless a
coi-serviceworker shim is added; WebGPU (when the browser/GPU expose it)
bypasses that.

| Setup | Spleeter | MDX-Net | SCNet (eco / balanced) | Pitch shift (per stem) |
|---|---|---|---|
| Computer (Ryzen 5 3450U, Chrome, WebGPU/Vega 8 or WASM) | ~1–2 min | ~6–12 min | ~2–4 / ~4–8 min (est.) | seconds |
| Phone browser (realme 11 Pro+, Dimensity 7050, WebGPU/WASM) | ~4–8 min | ~25–45 min (impractical) | ~4–10 / ~8–20 min (est., unmeasured) | ~15–30 s |
| Phone native (Grayjay fork, ORT 4-thread, for comparison) | ~1.5–3 min | ~8–20 min | — | realtime (Sonic) |
| Companion server on the computer, PWA as remote UI | ~1–2 min | ~4–8 min | ~1–2 / ~2–4 min (est.) | seconds |

## Verdict

- **Spleeter in the PWA is usable everywhere**, including the phone browser.
- **SCNet** (v0.7.0): desktop reference RTF 0.91 WebGPU / 1.7 WASM
  (M4 Max, step 0.25, @audio/neural-separate); eco step 0.5 halves the
  segment count at ~0.1 dB cost. Phone numbers above are estimates
  (RTF ~1.5–3.7 eco, ~3–7.4 balanced) until Jon's on-device run; a
  162 s song at eco is est. ~4–10 min. SCNet-large is ~3x SCNet —
  computer/companion tier.
- **MDX in the phone browser is not** — JS Bluestein DSP alone is ~RTF 0.9–1.2
  there before inference. Use MDX on the computer, or via the companion.
- Pitch shifting is cheap everywhere (RTF 0.066 here).
- WebGPU helps inference, not the JS DSP around it.

## Levers, in order

1. **coi-serviceworker** on Pages → cross-origin isolation → multi-threaded
   WASM (up to ~4× inference on phone/desktop).
2. **Web Worker** for separation so the UI never blocks (currently main thread).
3. **WASM FFT** (kissfft/pffft) or Float32 FFT — MDX DSP RTF 0.306 → target <0.05.
4. **Companion inference** for MDX/RoFormer/Demucs: PWA uploads PCM to the
   localhost companion, which runs native ONNX/PyTorch at full thread count.
5. Segment-size tuning per device class (fewer, larger segments on desktop).
