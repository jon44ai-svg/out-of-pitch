# out-of-pitch

PWA + Android APK for managing audio models, separating music into stems,
and pitch-shifting each stem independently. Separation runs on-device
(browser worker, or native ONNX Runtime in the APK) or via a small local
companion, which also provides the YouTube source and the quality tier
(see below).

**Live:** https://jon44ai-svg.github.io/out-of-pitch/ (GitHub Pages, deployed by Actions on every push to `main`)

**Android APK:** every version is auto-released to
[GitHub Releases](https://github.com/jon44ai-svg/out-of-pitch/releases) as
`out-of-pitch-v<version>.apk` by the Android CI workflow.
From v0.7.16 every APK is signed with one stable keystore, so updates
install in place (uninstall any pre-v0.7.16 APK once first). Signing
tradeoff + cert fingerprint: [android/signing/README.md](android/signing/README.md).

## What it does (v0.7.33)

- **Studio + music player** — pick a song from **Saved songs** (every upload /
  YouTube fetch is kept in OPFS across model switches and reloads) or upload
  a new file; pick a separation model, separate into stems, then pitch
  (−12…+12 st), gain, solo/mute, pan and 3-band EQ each stem. A sticky
  player bar (all tabs) has play/pause/stop, seek, ±10 s, loop, and
  Original/Stems preview switching at the same position; Media Session
  keeps the phone's music player / lock-screen controls in sync. Mixer
  edits apply live while playing. Keyboard shortcuts (Space, ←/→, `[`/`]`,
  1–9, M, +/−, `?`) are documented in Settings; MIDI is feature-detected
  only (no Web MIDI in the Android WebView).
- **Waveform + loop region** — canvas peaks for the original and each stem
  (OPFS-cached), drag-select / edge-adjust / tap-seek / double-tap-clear,
  Set A/B + Loop region toggle, synced playheads.
- **Key/BPM, transpose, tempo** — on-device analysis (BPM + key, confidence
  labeled, cached per song), target-key picker transposing all stems by the
  shortest path, and 0.5–1.5× pitch-preserved tempo (preview + exports).
- **Pitch preview** — dragging a pitch slider plays a fast granular preview
  window around the playhead; the full phase-vocoder render crossfades in
  when ready. Pitch shifting uses the built-in phase vocoder until the
  Rubber Band license decision (below).
- **Projects** — save/update a project under the mixer (stems as 16-bit WAV
  in OPFS, size shown, mixer + loop region + analysis persisted); load or
  delete from the Songs tab. Export a ZIP (mix + rendered stems +
  `project.json`) or share single stem/mix WAVs via Web Share / download.
- **Batch queue + A/B ensemble** — queue songs for sequential separation
  (model + route pickers, per-item status/cancel, results auto-saved as
  projects); or separate as B with a second model and A/B/Ensemble-preview
  the gain-aligned average before keeping A, B, or the ensemble.
- **Lyrics karaoke** — synced lyrics from LRCLIB (free, no key), highlight
  following the player clock, tap a line to seek, ±0.5 s sync offset,
  plain-lyrics fallback, per-song on-device cache.
- **Model library** — search/filter the catalog by task, exact download
  sizes and licenses where verified, download with progress + sha256
  verification into OPFS, delete, active model per task. **CSV import**
  for your own model list (`public/models.csv` is the bundled one); download
  policy in Settings (ask / automatic / never). **Storage manager** in
  Settings shows measured OPFS use by category with per-item delete.
- **YouTube source** — search YouTube (song/artist, with suggestions) or
  paste a URL; the companion searches and lists audio formats (codec /
  container / bitrate / sample rate / size, original language first), you
  choose the bitrate, it downloads into the Studio. Higher bitrate = better
  separation input.
- **Companion discovery** — on start (and via Settings → Find companion)
  the app probes the configured URL plus loopback ports 8787–8790,
  identity-checks the service, and persists the found URL. The APK also
  offers self-update from GitHub Releases.
- **Cloud sync / backup** — BYOK WebDAV to your own server: settings
  (minus the device-local companion URL), model picks, imported CSV and
  project metadata, optionally project ZIPs; merge keeps both sides of a
  project conflict. The WebDAV password stays device-local (never synced,
  exported, or logged). An offline backup file export/import carries the
  same payload without stem audio or password.
- **PWA** — installable, offline app shell; models/songs/projects persist
  in OPFS. The version is shown under the title; an "update ready" banner
  appears instead of silently running a stale build. All controls are
  in-app (custom pickers/dialogs/sliders — no Android-default widgets).

## Runnable today vs catalogued

Runnable **on-device** (ONNX Runtime Web in a dedicated worker, WebGPU→WASM;
in the APK, native ONNX Runtime with XNNPACK + a foreground service for
progress/Cancel, falling back to the worker with the reason shown):
**Spleeter 2-stem fp16** (37.5 MiB, MIT), **Spleeter 4-stem fp16**
(vocals/drums/bass/other, ~75 MiB, MIT weights / Apache-2.0 ONNX export),
**UVR MDX-Net** variants — Voc_FT and Voc_FT_4x, Kim Vocal 2, Inst HQ 3,
KARA 2 lead/backing (sha256-pinned; Kim/KARA have no per-file license, so
download-on-demand + credit) — and **SCNet / SCNet-large 4-stem int8**
(12.3 / 43.0 MiB, MIT weights, drums/bass/other/vocals; eco heaviness
recommended on phone). The Studio model picker groups models by where they
run; catalogued-only models sit below, disabled, with size + reason.

Runnable **via the companion** (job API with progress/cancel/queue):
**HTDemucs** (first run ~80 MB on the companion; weights are
scientific-use-only, never bundled), **Mel-Band RoFormer Kim** (MIT,
~913 MB first run, est. 10–15 min eco), and **cleanup** models
DeNoise-Lite (~18 MB), DeEcho-DeReverb (~224 MB) and De-Echo-Aggressive
(~127 MB; no per-file license, download-on-demand + credit). Companion
native Spleeter/MDX/SCNet are also available as a faster route.

The rest of the catalog — BS-RoFormer (viperx unlicensed), SAM Audio, RVC,
Seed-VC, So-VITS-SVC, Rubber Band, Stable Audio, AudioLDM, DeepFilterNet3 —
is managed/listed with verified sizes and licenses where known; see
`docs/research/model-catalog.md`. Blocked on decisions/feasibility, not
code: **Rubber Band** pitch (GPL/commercial license decision),
**embedded YouTube** in the APK (NewPipeExtractor / youtubedl-android are
GPL-3.0; assessment in `docs/research/embedded-companion.md`), **voice
conversion** (RVC/Seed-VC not cleanly installable in Termux — see
`docs/research/voice-conversion.md`), and a **Modal cloud** GPU tier
(pending Jon's signup). Roadmap + per-item status: `docs/ROADMAP.md`,
`docs/STATUS.md`.

## Companion (YouTube + quality tier)

A browser cannot fetch YouTube audio directly (CORS, forbidden headers,
signature deciphering, PO tokens) — that's why Grayjay runs its YouTube
plugin in a native host. This repo mirrors that split via
`companion/server.mjs` on localhost, which also runs the heavier models
the browser/APK shouldn't: HTDemucs, Mel-Band Kim and cleanup via a job
API (`POST /jobs`, progress/cancel/queue), plus native Spleeter/MDX/SCNet
via `/separate`. The app auto-discovers it on loopback ports 8787–8790.

```bash
npm run companion   # http://localhost:8787, needs yt-dlp on PATH
```

On the phone (Termux), use the step-by-step zsh script instead — it installs
uv + yt-dlp (via uv), downloads the code, and starts the companion; every
step is cached/idempotent and network steps retry/resume, so re-running after
a drop or restart continues where it left off:

```bash
zsh companion/termux.zsh          # UPDATE=1 to refresh code + yt-dlp
```

v1 searches and lists/downloads formats via yt-dlp behind the API the Grayjay-plugin host
will expose; v2 fetches Grayjay's `YoutubeScript.js` at runtime (AGPL — never
vendored) and runs it with bridge shims. Design + evidence:
`docs/research/grayjay-youtube-source.md`.

## Develop

```bash
npm ci
npm run dev        # Vite dev server
npm test           # vitest: unit + integration + UI (jsdom) + perf budgets
npm run bench      # timing table (DSP RTF on this machine)
npm run test:coverage
npm run build      # typecheck + production build
```

CI (`.github/workflows/ci.yml`) runs typecheck + tests + build on push/PR;
`.github/workflows/deploy.yml` deploys to GitHub Pages on push to `main`.

## Layout

```
src/catalog/    CSV parsing, merge, search
src/storage/    OPFS model store, settings, active-model-per-task
src/audio/      decode/resample, WAV encode, STFT/FFT, phase-vocoder pitch
src/engines/    separation engine contract + Spleeter/MDX/SCNet (ONNX Runtime Web)
src/youtube/    companion client (search + formats) + format ranking
src/ui/         Studio / Library / YouTube / Settings views
companion/      localhost server: YouTube source + quality-tier jobs + native separation
public/models.csv  bundled model catalog (import your own in the Library)
docs/research/  model catalog, Grayjay YouTube source, relevant-repos.xlsx (50 repos, 1k+ stars)
docs/PERFORMANCE.md  measured DSP timings + phone-vs-computer estimates
```
