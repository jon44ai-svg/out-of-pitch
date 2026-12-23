# Medium & long-form lessons: browser stem separation, WebGPU inference, DJ/DAW web apps

Researched 2026-12-23 for out-of-pitch. Jon asked for Medium articles by people
who built such projects; the two most on-point build logs turned out to be on
a personal blog and dev.to (included, labelled), the rest are Medium. Each
entry: what they built, key lessons, and the concrete application to
out-of-pitch — especially Jon's asks: generation ~3x faster even at slightly
lower quality, a user-chosen "heaviness" (CPU/GPU budget) so the phone stays
usable, live CPU/RAM/GPU/disk meters, worker architecture, and DJ-grade UX.

Current out-of-pitch baseline (docs/PERFORMANCE.md): separation runs on the
main thread; Spleeter DSP RTF 0.035, MDX DSP RTF 0.306 (JS Bluestein FFT,
n_fft=7680); GitHub Pages can't set COOP/COEP so WASM is 1-thread; WebGPU
when available. Phone browser MDX estimated 25–45 min/song — impractical.

---

## 1. MixApart: AI Stem Separation That Runs in the Browser — Christoph Bauer (personal blog, Dec 2026)
https://christophbauer.dev/blog/mixapart-ai-stem-separation-in-the-browser

Built: htdemucs / htdemucs_6s in-browser (ONNX opset 17, ORT Web, WebGPU),
practice mixer (faders, mute/solo, tempo 50–125%, per-stem transpose, A/B
loop), optional labelled server mode. 4.5-min song ≈18 s on a gaming laptop.

Lessons:
- **Graph contains only the forward pass**; STFT/iSTFT/normalisation run in
  TypeScript around it (segment 343,980 samples ≈7.8 s, FFT 4096, hop 1024).
  Numerical porting errors don't crash — they quietly sound worse. He built a
  **reference harness**: Python fixtures for every intermediate stage, TS
  tests compare stage-by-stage; ONNX vs PyTorch MAE 1e-6..1e-5.
- **Shipping big models**: 174 MB (4-stem) + 115 MB (6-stem) + 29 MB runtime;
  ask before first download, warn on mobile data, split into 20 MB parts with
  per-part SHA-256 in a manifest, verify before Cache Storage; runtime files
  copied unchanged from npm with recorded hashes.
- **Inference in a Web Worker**, outputs kept in GPU buffers; WASM-SIMD
  fallback is much slower — say so *before* starting, don't let a progress
  bar crawl.
- **Memory pre-flight**: stems are uncompressed f32 stereo ≈350 KB/s/stem;
  estimate need from song length × stems, compare with
  `navigator.deviceMemory` (assume 4 GB if unreported), show max song length
  up front instead of failing halfway.
- **Honest mode labelling**: server fallback is explicit opt-in, never silent;
  "runs in your browser" is only honest if exceptions are visible.
- **Mixer UX**: coloured waveforms on shared timeline, level meters showing
  what actually reaches the mix (muted looks silent), Signalsmith Stretch
  (WASM in AudioWorklet) for tempo/pitch, solo expands waveform + own tempo.

Apply to out-of-pitch:
- Adopt the reference-harness pattern for MDX/Spleeter DSP (fixtures from the
  Grayjay Kotlin port) — our Bluestein bug is exactly the class this catches.
- Memory pre-flight + max-length/clip offer before separation (heaviness UI).
- Chunked, hash-verified model downloads (we have whole-file sha256 in OPFS;
  add 20 MB parts + resume for MDX/RoFormer-sized models).
- Mixer: per-stem level meters, mute/solo, A/B loop, waveform timeline —
  direct template for Jon's visual-DJ ask. Signalsmith Stretch (MIT) is a
  candidate to replace/augment our phase vocoder for realtime pitch.

## 2. How we run a vocal remover inside the browser — Sudeep Jain (dev.to, Dec 2026)
https://dev.to/sudeep_jain_58b6daeab299b/how-we-run-a-vocal-remover-inside-the-browser-5a51

Built: two-tier browser vocal remover — Fast = Spleeter 2-stem int8 (25 MB),
Studio = HTDemucs-ft fp16 (158 MB); worker + ORT Web; phone memory guard.

Lessons (the most directly transferable of all sources):
- **`graphOptimizationLevel: "disabled"` for big models**: ORT's default
  builds a transformed graph copy in WASM memory; 158 MB model died with
  `std::bad_alloc` at session creation on WebGPU *and* CPU. Disabling loads.
- **Fresh worker per run, terminated after**: an ORT session holds GPU
  memory; a long-lived worker keeps it across songs. Main thread decodes at
  44.1 kHz and *transfers* channel buffers (no copy).
- **Capability detection**: `navigator.gpu` existing ≠ adapter available
  (blocked GPU/VM returns null). Try providers one at a time, report which
  worked. WASM pinned `numThreads=1` (no COOP/COEP → no SharedArrayBuffer);
  ORT wasm served from own path, not CDN.
- **Overlap is compute**: 10% segment overlap instead of Demucs' 25% —
  cost is `1/(1-overlap)`, linear-ramp crossfade hides seams (two linear
  ramps sum to 1 at any overlap; Hann only at 50%). Silent segments
  (peak ≤0.001) skip the model entirely.
- **Instrumental = mix − vocals**: free, and stems always sum to input.
- **Memory model**: peak = worker estimate + 3× source + 2× stems + 2× model
  (downloaded bytes + session coexist). Budget: half of deviceMemory on
  desktop, quarter on phone (assume 2 GB phone / 4 GB else). If it doesn't
  fit, offer longest clip (10 s steps) with user-chosen start.
- Model cache: streamed fetch with real-byte progress, CacheStorage keyed by
  URL, Content-Length check, storage-full = session-only fallback, visible
  cache size + delete button.

Apply to out-of-pitch (3x + heaviness):
- Overlap 25%→10% ≈ 1.2x; silent-segment skip on intros/outros/breaks;
  mix−vocals already our MDX residual trick — extend to Spleeter accompaniment
  option. int8 Spleeter tier = the "slightly lower quality, much faster"
  heaviness level Jon asked for.
- graphOptimization disabled for ≥100 MB models (RoFormer/Demucs) — likely a
  real crash source on Jon's phone.
- Fresh-worker-per-run + transfer buffers = worker architecture blueprint.
- Their memory formula + clip offer = heaviness guardrail; show the estimate
  in the resource panel before starting.

## 3. htdemucs-web-onnx: mixed precision, 21-piece chained split — monteslu (Hugging Face model card)
https://huggingface.co/monteslu/htdemucs-web-onnx

Not an article, but the key heaviness/pacing technique: one ORT session =
200–330 ms monolithic GPU bursts that freeze any UI sharing the GPU.
Splitting the graph into 21 chained pieces (~10–30 ms submissions) and
draining the queue between pieces keeps a 30–60 Hz UI at full frame rate
(measured: steady 30 fps vs 12–18 fps with 330 ms freezes; ~22x realtime
back-to-back, ~8x with compositor-friendly pacing). Mixed precision: fp16
except Conv/ConvTranspose kept fp32 (full fp16 wrecks drums/bass; mixed
keeps per-stem correlation ≥0.9998). Boundary tensors stay on GPU via
`preferredOutputLocation: 'gpu-buffer'`; fp16-fragile input-normalisation
prologue pinned to CPU (`forceCpuNodeNames`) or NaN.

Apply: this is the mechanism behind a real **heaviness slider** — pacing
delay between segment/piece submissions trades throughput for UI/phone
responsiveness (e.g. Light = paced + smaller overlap + int8/fp16, Balanced =
paced WebGPU, Max = back-to-back). Even without graph splitting, pacing
between our segments + yielding to the event loop gives most of the benefit.

## 4. WebGPU for ML: In-Browser Inference Under 30ms — Thinking Loop (Medium, Sep 2025)
https://medium.com/@ThinkingLoop/webgpu-for-ml-in-browser-inference-under-30ms-879d107c6f86

Lessons: sub-30 ms only for small/mid models after warm-up; the two
conditions that matter are (1) avoid device↔host copies — keep tensors on
GPU, use ORT I/O binding; (2) fixed shapes enable graph capture and cut
per-inference setup. Warm up once, then avoid CPU round-trips.

Apply: our segment shapes are already fixed — keep them so; audit every
`session.run` output readback (MDX mask math in JS forces a GPU→CPU copy per
segment; consider moving mask/residual into the graph or a WebGPU compute
shader in Fast mode). Warm-up run on model select, not on Separate click.

## 5. 8 WebGPU + ONNX Runtime Web Inference Guides — Modexa (Medium, Oct 2025)
https://medium.com/@Modexa/8-webgpu-onnx-runtime-web-inference-guides-4220cff29ad8

Lessons: feature-gate WebGPU with WASM fallback, never assume; worker offload
keeps UI 60 FPS; quantization rule of thumb — ship quantized if quality drop
<1–2% and latency improves >25%; IO binding keeps tensors on device; cache
graphs/weights/pipelines; zero-copy preprocessing into typed arrays.

Apply: quantization policy for the catalog (int8 Spleeter, fp16 MDX already;
evaluate int8 MDX), precache ORT runtime in the service worker instead of
CDN-on-first-use, typed-array reuse (preallocated segment buffers) in DSP.

## 6. Under the Hood of a Browser DAW: Three-Thread MIDI Synthesizer — Oleg Klenitsky (Medium, Dec 2026)
https://medium.com/@klenitskiy.oleg/under-the-hood-of-a-browser-daw-building-a-three-thread-midi-synthesizer-soundfont-engine-31d013ae290d

Lessons: strict three-thread partition — main thread = conductor/audio-graph
topology only; Web Worker = clock + heavy I/O; AudioWorklet = realtime DSP
(128-sample quanta, ~2.9 ms, isolated from DOM/GC). Naive single-thread Web
Audio stutters because UI, GC and sample math share one thread.

Apply: out-of-pitch target architecture = main (UI/state) + separation
worker (ORT + DSP) + AudioWorklet (stem playback, pitch/gain/mute, meters).
Pitch sliders then never block on separation, and meters read from the
worklet — the DJ feel Jon wants. Reset-on-slider-release and detach/attach
levels are main-thread state ops, instant by construction.

## 7. Spleeter vs Demucs: Which AI Stem Separator Wins? — Nicolas Oulianov (Medium, Dec 2025)
https://medium.com/@nicolas.oulianov_99035/spleeter-vs-demucs-which-ai-stem-separator-wins-e13d15b9e040

Lessons: Spleeter = spectrogram U-Net soft masks + Wiener filter, ~100x
realtime on GPU, fine on modest CPUs (spectrogram compresses time ~40x);
Demucs = waveform/hybrid-transformer, quality-first. Speed/quality is an
architecture choice, not a tuning knob. (License note from our own research:
htdemucs weights are scientific-use-only per author despite MIT labels
elsewhere — MixApart's "MIT licence" claim should not be relied on.)

Apply: heaviness levels map to model tiers, not just pacing: Light =
Spleeter int8, Balanced = MDX fp16 WebGPU, Studio = Demucs/RoFormer via
companion. Present expected time + quality tradeoff per tier before starting.

## 8. Serverless is Dead / browser-AI explainers — Kapil Khatik; Rohit Kushwaha; TechPanda (Medium, 2026)
https://kapildevkhatik.medium.com/serverless-is-dead-how-to-run-a-3b-llm-entirely-in-your-users-browser-0-infra-cost-d4606089f9b5
https://medium.com/@imrohitkushwaha2001/your-browser-is-now-an-ai-the-cloud-didnt-see-it-coming-26666e3cec2c
https://medium.com/@techpanda44/building-a-browser-based-ai-feature-with-no-backend-3810aa50b34d

Generic but consistent: golden rule = inference in a Web Worker; quantize
(q4f16/int8) to fit tab memory; download once + cache (IndexedDB/Cache
Storage); detect adapter, fall back WASM; stream progress from the worker.
Mobile Firefox WebGPU still lagging — capability-detect, never UA-sniff.

## 9. How AI Audio Tools Get Latency Low Enough to Play — Sourabh (Medium)
https://medium.com/@sourabh_52353/how-ai-audio-tools-get-latency-low-enough-to-play-05adc9198a12

Lessons: 128-frame quantum = 2.67 ms @48 kHz, double-buffered ≈5.8 ms
output; AudioWorklet runs JS/WASM on the audio thread; **WebGPU is not
available inside AudioWorklet** — GPU inference lives on another thread and
passes audio via shared buffers; report `baseLatency`/`outputLatency` and
compensate.

Apply: stem playback/pitch in worklet, separation in worker, ring-buffer
between them if we ever do streaming preview; show measured latency in the
resource panel.

---

## Synthesis for Jon's asks

**Why step 4 (separation) is slow today:** main-thread execution (UI +
DSP + inference contend), MDX JS Bluestein DSP RTF 0.306 before inference,
1-thread WASM on Pages when WebGPU is absent, 25%-class overlap, GPU→CPU
readback per segment for mask math, no silent-segment skip, no warm-up.

**3x faster, slightly lower quality (stacked, multiplicative):**
worker offload (responsiveness, not raw speed) + overlap 10% (~1.2x) +
silent-skip (song-dependent) + int8/fp16 tiers (~1.5–2x) + WASM FFT or
graph-side STFT for MDX DSP (attacks the 0.306 RTF) + coi-serviceworker
multi-thread WASM where WebGPU absent + keep outputs on GPU. Plausible
combined 2.5–4x on phone; verify with perf tests per change.

**Heaviness control (user-chosen budget):** Light (int8 Spleeter, paced
segments, 10% overlap, clip guard) / Balanced (MDX WebGPU, paced) / Max
(back-to-back, full overlap, companion offload offered). Pacing = delay
between segment submissions (monteslu piece-pacing principle).

**Resource meters — honest limits:** browsers expose no true CPU/GPU %
for the tab. Show what's real: JS heap (`performance.memory`, Chromium),
storage estimate/quota, deviceMemory, segment throughput + ETA, worker
busy %, long-task/frame rate, WebGPU adapter info. Label estimates as
estimates; companion can report real host CPU/RAM when used.

**Worker architecture:** main = UI/state/settings; separation worker =
ORT session + DSP, fresh per run, transferable buffers, progress + cancel;
AudioWorklet = playback graph (per-stem gain/mute/solo/pitch, meters).
Settings/presets/logs export-import are main-thread JSON — cheap once
state is centralized.
