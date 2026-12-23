# out-of-pitch research — index

All research behind out-of-pitch (PWA for stem separation + per-stem pitch),
sorted by topic, with what each file concludes and how the files connect.
Written 2026-12-23. Terms are explained in [GLOSSARY.md](GLOSSARY.md).
Live feature progress is in [../STATUS.md](../STATUS.md).

## Reading order (shortest path to understanding the app)

1. **[../STATUS.md](../STATUS.md)** — where every feature stands right now (% done).
2. **[model-catalog.md](model-catalog.md)** — which AI models exist, which can run
   in a browser, sizes and licenses. This decides what the Library offers.
3. **[../PERFORMANCE.md](../PERFORMANCE.md)** — measured timings + phone-vs-computer
   estimates. This sets expectations for separation speed.
4. **[perf-3x-plan.md](perf-3x-plan.md)** — why separation ("step 4") is slow on
   Jon's phone and the ordered plan to make it ~3× faster + heaviness tiers.
5. **[grayjay-youtube-source.md](grayjay-youtube-source.md)** — how YouTube audio
   is sourced (Grayjay plugin analysis; why a localhost companion exists).
6. **[inspiration-20-repos.md](inspiration-20-repos.md)** + **[relevant-repos.xlsx](relevant-repos.xlsx)**
   — repos to copy/learn from (20 curated; 50 in the spreadsheet).
7. **[medium-lessons.md](medium-lessons.md)** — lessons from people who built
   browser stem separation / WebGPU inference / DJ web apps.

## The files

### [../STATUS.md](../STATUS.md) — feature dashboard
One table: every requested feature, status, % complete. Updated as work lands.
Start here to know "how far along is X".

### [model-catalog.md](model-catalog.md) — audio model catalog research
All 12 models Jon listed (BS-RoFormer, Mel-Band RoFormer, HTDemucs, MDX-Net,
SAM Audio, Spleeter, RVC, Seed-VC, So-VITS-SVC, Rubber Band, Stable Audio,
AudioLDM): verified sizes, licenses, ONNX availability, runtime class
(browser / companion / catalog-only), and the recommended CSV rows that became
`public/models.csv`.
**Key conclusions:** browser-runnable today = Spleeter 2/4-stem fp16 (MIT),
UVR MDX-Net Voc_FT (66.8 MB, MIT-with-credit), Mel-Band RoFormer Kim fp16
(464 MB, desktop-class). License red flags: HTDemucs weights are
scientific-use-only (not MIT, despite community repos claiming MIT);
BS-RoFormer viperx has no stated license (personal use only); Rubber Band is
GPL-or-commercial (decision pending); SAM Audio / Stable Audio are gated and
multi-GB (catalog-only).

### [../PERFORMANCE.md](../PERFORMANCE.md) — measured + estimated timings
Vitest perf budgets measured on the VM (Spleeter DSP RTF 0.035, MDX DSP
RTF 0.306, pitch RTF 0.066) and labeled estimates for a 4-minute song:
computer Spleeter ~1–2 min / MDX ~6–12 min; phone browser Spleeter ~4–8 min
(usable), MDX ~25–45 min (impractical); native Grayjay fork is faster.
**Key conclusion:** Spleeter is the phone model; MDX belongs on computer or
companion until the perf plan lands. Levers listed in payoff order.

### [perf-3x-plan.md](perf-3x-plan.md) — why step 4 is slow + 3× plan
Diagnosis of ~90% phone compute during separation: (1) all DSP (STFT/iSTFT,
masking, crossfade) is synchronous JS on the main thread — UI starves;
(2) MDX needs Bluestein FFT (n_fft=7680), Float64, fresh allocations —
DSP alone est. RTF 0.9–1.2 on the phone before inference; (3) inference is
serialized, EP (WebGPU vs 1-thread WASM) unverified, redundant iSTFTs.
**Plan, ordered:** Web Worker → residual stems (skip redundant iSTFT,
−25–35% DSP) → WASM/Float32 FFT (MDX DSP target RTF <0.05) → less overlap →
coi-serviceworker multi-thread WASM → ORT options + per-segment timing log.
Combined estimate: MDX phone 25–45 → 6–12 min, Spleeter 4–8 → 2–4 min.
Defines the **heaviness tiers** (Eco/Balanced/Max) and honest resource-display
proxies (browsers expose no true CPU/GPU %).

### [grayjay-youtube-source.md](grayjay-youtube-source.md) — Grayjay YouTube source
Can out-of-pitch use "the same sources Grayjay uses" for YouTube? Analysis of
the Grayjay YouTube plugin (4.3 MB JS, AGPL-3.0, expects host globals:
synchronous `http`, `bridge`, `domParser`…).
**Key conclusions:** in a browser PWA: impossible (sync HTTP, CORS, forbidden
headers). In a Node companion: plausible with shims (worker + Atomics.wait,
jsdom, fetch script at runtime — don't vendor AGPL). Formats: Opus/WebM
itag 251 ~128–160 kbps 48 kHz is the best free source; sample rate isn't in
the plugin's output (infer or probe). Adopted architecture: PWA + optional
localhost companion; v1 companion uses yt-dlp, v2 would host the real plugin.
Biggest risk: YouTube anti-bot churn (PO tokens, SABR, cipher rotation).

### [inspiration-20-repos.md](inspiration-20-repos.md) — 20 repos to copy/learn from
Curated for the current feature wave (autocomplete, separate Audio Library,
mixer mute/detach, presets, export formats, resource monitor, visual DJ),
stars/licenses verified 2026-12-23, each mapped to the feature it informs.
Highlights: python-audio-separator (model-zoo pattern), waveform-playlist
(mute/solo/detach model), Tone.js (channel/meter graph), Butterchurn
(visual-DJ presets), transformers.js (device/dtype/progress), ffmpeg.wasm
(MP3/M4A/Opus export), Dexie (library + autocomplete). Ends with a suggested
adoption order.

### [relevant-repos.xlsx](relevant-repos.xlsx) — 50-repo spreadsheet
The wider sweep: exactly 50 repos ≥1,000 stars with creator, type, category,
stars/forks, language, license, description, relevance 1–5, use-for-out-of-pitch,
URL, last pushed, topics + a "Notes & top 5" sheet. Top 5: python-audio-separator,
UVR GUI, transformers.js, yt-dlp, wavesurfer.js + waveform-playlist.
The 20-repo file above is the actionable subset for the current wave.

### [medium-lessons.md](medium-lessons.md) — Medium & long-form lessons
9 articles/build logs by people who shipped browser stem separation, WebGPU
inference, and browser DAWs, each distilled to concrete applications here.
**Key lessons:** pace segment submission so the UI holds 30–60 fps; skip
silent segments; int8 Spleeter as the light tier; `graphOptimizationLevel:
"disabled"` for ≥100 MB models (ORT graph-copy OOM); fresh worker per run;
three-thread architecture (UI + separation worker + AudioWorklet); honest
resource meters. Also flags a wrong "htdemucs is MIT" claim in one article —
consistent with model-catalog.md's license warning.

## How they connect

```
model-catalog.md ──► what the Library offers + CSV rows
        │
PERFORMANCE.md ────► how fast each runnable model is (phone vs computer)
        │
perf-3x-plan.md ───► why it's slow + how to fix it + heaviness tiers
        ▲
medium-lessons.md ─┘  (external evidence for the same fixes)
inspiration-20-repos.md ─► UX/architecture patterns for mixer, library, visuals
relevant-repos.xlsx ─────► the 50-repo pool those 20 were picked from
grayjay-youtube-source.md ► why YouTube needs the companion (and its v2 path)
STATUS.md ───────────────► live % per feature, updated as the above land
GLOSSARY.md ─────────────► plain-language terms used across all files
```

## Conventions used in these files

- **Measured** = actually run and timed; **estimated** = extrapolation, labeled.
- **UNVERIFIED** = not confirmed from a primary source; don't rely on it.
- Sizes are exact bytes where a source states them; otherwise "size unknown"
  in the UI — never fabricated.
- License claims are checked against author statements, not repo tags
  (community ONNX repos mislabel weights, e.g. HTDemucs as MIT).
