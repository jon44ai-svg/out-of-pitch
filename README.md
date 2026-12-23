# out-of-pitch

PWA for managing audio models, separating music into stems, and pitch-shifting
each stem independently. Everything runs locally in the browser except the
YouTube source, which goes through a small local companion (see below).

**Live:** https://jon44ai-svg.github.io/out-of-pitch/ (GitHub Pages, deployed by Actions on every push to `main`)

**Android APK:** every version is auto-released to
[GitHub Releases](https://github.com/jon44ai-svg/out-of-pitch/releases) as
`out-of-pitch-v<version>.apk` by the Android CI workflow.
From v0.7.16 every APK is signed with one stable keystore, so updates
install in place (uninstall any pre-v0.7.16 APK once first). Signing
tradeoff + cert fingerprint: [android/signing/README.md](android/signing/README.md).

## What it does (v0.4.2)

- **Studio** — pick a song from **Saved songs** (every upload / YouTube fetch
  is kept in OPFS and stays selectable across model switches and reloads;
  the song selector is separate from the model selector), or upload a new
  file; pick a separation model (every catalog model shows its size, exact
  where verified, `~` where catalogued), separate into stems, then pitch
  (−12…+12 st) and gain each stem, play them together, export stem/mix WAVs.
- **Model library** — search/filter the catalog by task, see exact download
  sizes and licenses, download with progress + sha256 verification into OPFS,
  delete, and choose the active model per task (separation, voice conversion,
  pitch DSP, generation, prompt isolation).
- **CSV import** — import your own model list (`public/models.csv` is the
  bundled one; format documented in `src/catalog/csv.ts`). Download policy in
  Settings: ask first (with total size), download automatically, or never.
- **YouTube source** — search YouTube (song/artist) or paste a URL; the
  companion searches (`GET /youtube/search`, yt-dlp `ytsearch`) and lists
  audio formats (codec/container/bitrate/sample rate/size, original
  language first), you choose the bitrate, it downloads and lands in the
  Studio. Higher bitrate = better separation input. (Search needs a current
  companion: on the phone re-run with `UPDATE=1 zsh companion/termux.zsh`.)
- **PWA** — installable, offline app shell; models persist in OPFS. The
  version is shown under the title; the shell is network-first and an
  "update ready" banner appears instead of silently running a stale build.
  Separation is single-flight (controls disable while running, Cancel only
  while busy) and ONNX inference is serialized, so a second tap can't fail
  with "Session already started" (bug #5).

## Runnable today vs catalogued

Runnable in-browser now (ONNX Runtime Web, WebGPU→WASM, engines ported from
Jon's Grayjay fork): **Spleeter 2-stem fp16** (37.5 MiB, MIT),
**Spleeter 4-stem fp16** (vocals/drums/bass/other, ~75 MiB, MIT weights /
Apache-2.0 ONNX export), **UVR MDX-Net Voc_FT** (63.7 MiB) and
**SCNet / SCNet-large 4-stem int8** (12.3 / 43.0 MiB, MIT weights,
drums/bass/other/vocals; eco heaviness recommended on phone). The Studio
model picker groups these under "Works in this browser"; catalogued-only
models sit below, disabled, with size + reason. All controls are in-app
(custom pickers/dialogs/sliders — no Android-default widgets; only the OS
file picker itself is the system's, as browsers require). The rest of the catalog — BS-RoFormer,
Mel-Band RoFormer, HTDemucs, SAM Audio, RVC, Seed-VC, So-VITS-SVC, Rubber
Band, Stable Audio, AudioLDM — is managed/listed with verified sizes and
licenses where known; see `docs/research/model-catalog.md` for which are
browser-feasible, companion-only, or catalog-only, and the license red flags
(HTDemucs weights are *not* MIT; BS-RoFormer viperx is unlicensed;
Rubber Band is GPL/commercial). Pitch shifting currently uses a built-in
phase vocoder (`src/audio/pitch.ts`, unit-tested) until the Rubber Band
license decision is made.

## YouTube companion

A browser cannot fetch YouTube audio directly (CORS, forbidden headers,
signature deciphering, PO tokens) — that's why Grayjay runs its YouTube
plugin in a native host. This repo mirrors that split: the PWA depends on
outside code **only for YouTube**, via `companion/server.mjs` on localhost.

```bash
npm run companion   # http://localhost:8787, needs yt-dlp on PATH (v1)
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
companion/      localhost YouTube source server
public/models.csv  bundled model catalog (import your own in the Library)
docs/research/  model catalog, Grayjay YouTube source, relevant-repos.xlsx (50 repos, 1k+ stars)
docs/PERFORMANCE.md  measured DSP timings + phone-vs-computer estimates
```
