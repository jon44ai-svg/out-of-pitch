# Glossary — plain language, with out-of-pitch context

Terms used across the research files and the app. Each entry: what it means,
then why it matters here.

## PWA / install terms

**PWA (Progressive Web App)** — a website that can be "installed" like an app:
home-screen icon, full-screen window, offline cache (service worker).
out-of-pitch is a PWA hosted on GitHub Pages; no app store involved.

**WebAPK** — a real, signed Android APK that Chrome (with Play services) or
Samsung Internet mints server-side from a PWA's manifest. It gets a proper
app entry, intent filters, share target. Firefox/Edge/Brave **cannot** produce
WebAPKs — they only create browser-badged home-screen shortcuts. That's why
out-of-pitch "installs" differently in Chrome vs Firefox (bug #2).

**TWA (Trusted Web Activity)** — an Android app shell (built with Bubblewrap /
PWABuilder) that opens your PWA full-screen in Chrome's engine. A way to get a
real APK entry without rewriting the app. Caveat for out-of-pitch: the
`assetlinks.json` proof file must sit at the domain root
(`jon44ai-svg.github.io/.well-known/`), not under `/out-of-pitch/`.
Google's future browser-neutral "TWA Installer" is Android 17+; Jon's realme
is Android 15, so it doesn't help yet. **GeckoView** is the Firefox-engine
equivalent (~100 MB engine bundled, own updates).

**Manifest** — `manifest.webmanifest`: name, icons, display mode. Firefox
Android offers "Install / Add app to Home screen" (standalone) only if the
manifest has name/short_name, `display` ≠ `browser`, and a PNG icon ≥192px —
our original SVG-only icon failed that, hence the plain shortcut.

**Service worker (SW)** — background script caching the app shell for offline
use. Risk: a new SW can take over while the open page still runs the old
bundle (stale UI bugs) — out-of-pitch shows an update-ready banner for this.

## Storage

**OPFS (Origin Private File System)** — private per-site file storage in the
browser; survives reloads, works offline, no permission prompt. out-of-pitch
stores downloaded models and saved songs there (`models/<id>/…`). If OPFS is
unavailable, storage falls back to in-memory and the UI says "session-only".

**COOP/COEP + cross-origin isolation** — HTTP headers that unlock
multi-threaded WASM (`SharedArrayBuffer`). GitHub Pages can't set them, so
WASM inference on the live site is 1-thread. **coi-serviceworker** is a
service-worker trick that fakes the headers — a planned perf lever.

## Inference / models

**ONNX** — portable model file format. **ORT (ONNX Runtime)** runs ONNX
models; **ONNX Runtime Web** is the browser build, loaded from CDN on first
use. **EP (execution provider)** = the backend ORT actually uses: WebGPU
(GPU) or WASM (CPU). "WebGPU available" ≠ "WebGPU ran" — we don't log the
actual EP yet, which perf-3x-plan.md calls out.

**WebGPU / WASM** — WebGPU = GPU compute in the browser (Mali-G68 on Jon's
phone supports it); WASM = compiled code on CPU. Separation prefers WebGPU,
falls back to WASM (1 thread on Pages — slow for MDX).

**fp16 / int8** — model weight precision. fp16 = half-size floats (Spleeter
2-stem fp16 = 37.5 MiB total). int8 = quarter-size, faster, slightly lower
quality — the proposed "light tier" for Eco mode.

**Stem** — one separated layer of a song (vocals, accompaniment, drums…).
**2-stem** = vocals + everything else; **4-stem** adds drums/bass/other.

**Magnitude mask vs complex spectrogram** — Spleeter predicts a mask over
frequency magnitudes (only up to ~11 kHz; sibilance leaks into music stem).
MDX-Net predicts the complex spectrogram (phase included, up to ~17.6 kHz) —
better vocal isolation, much heavier DSP.

**Residual stem** — a stem computed by subtraction (accompaniment = mix −
vocals) instead of its own inverse transform. Skipping redundant iSTFTs this
way is a 25–35% DSP saving in the perf plan.

## DSP terms

**STFT / iSTFT** — Short-Time Fourier Transform: slice audio into overlapping
windows, FFT each into frequencies; iSTFT converts back. The models work in
frequency space, so every segment pays STFT + iSTFT in JS around inference.

**FFT / n_fft / hop** — Fast Fourier Transform; `n_fft` = window size
(Spleeter 4096, MDX 7680), `hop` = step between windows (1024). Bigger
n_fft = finer frequency detail, more compute.

**Bluestein** — an FFT algorithm for sizes that aren't powers of two. MDX's
n_fft=7680 needs it: 3×16384 FFTs per frame in Float64 JS. This is the single
biggest DSP cost on the phone (est. RTF 0.9–1.2 before inference) and why MDX
is impractical in the phone browser today. A WASM/Float32 FFT is the fix.

**Segment / overlap / crossfade** — songs are separated in chunks
(Spleeter ~11.9 s, MDX ~5.9 s) with 1 s overlap blended linearly so seams
don't click. Overlap is wasted recompute: MDX wastes ~20% of segments.
Less overlap = faster, slightly worse seams — a heaviness-tier knob.

**Phase vocoder** — the built-in pitch shifter: time-stretch in frequency
space, then resample, so pitch changes but duration doesn't. Cheap everywhere
(RTF 0.066). **Rubber Band** is the higher-quality library alternative,
catalogued pending its GPL/commercial license decision.

**RTF (real-time factor)** — processing time ÷ audio duration. RTF 0.5 =
a 4-minute song in 2 minutes; RTF 1.0 = as slow as playback; lower is faster.

## Heaviness tiers (user-chosen phone load)

**Eco** — phone stays usable for other things: Spleeter 2-stem, 0.25 s
overlap, yielding/duty-cycle sleeps between segments, pause on hidden tab /
low battery. Slightly lower quality, much lower heat/battery drain.

**Balanced** — default: MDX or Spleeter-4, 0.5 s overlap, WebGPU in a worker,
~80% duty cycle, UI responsive.

**Max** — fastest wall-clock, hogs the phone: full 1.0 s overlap, no
yielding, companion inference for the big models. This is roughly today's
behavior (~90% compute) — fine when plugged in and not using the phone.

**Duty cycle / yielding** — deliberately sleeping between work chunks so the
UI and other apps get CPU. Pacing segment submission is how other browser
separators hold 30–60 fps instead of freezing.

**Web Worker / AudioWorklet** — background threads. Separation belongs in a
Web Worker (main thread = UI only); playback/meters belong in an
AudioWorklet. WebGPU isn't available inside an AudioWorklet.

## YouTube / companion terms

**Companion** — small localhost server (`companion/server.mjs`, Node stdlib,
127.0.0.1:8787) the PWA talks to for YouTube search/formats/download, because
browsers can't fetch YouTube audio directly (CORS). Phone + browser must be
the same device; LAN companion from the Pages PWA is mixed-content blocked.
**Private-Network-Access CORS** is the header dance letting an HTTPS page
call http://localhost.

**InnerTube / itag** — YouTube's internal API; itag = format id
(251 = Opus/WebM ~128–160 kbps 48 kHz, best free; 140 = AAC ~128k 44.1 kHz;
141 = 256k premium only). **PO token / SABR / cipher** = YouTube anti-bot
machinery that breaks scrapers periodically — why yt-dlp fallback matters.

**Grayjay plugin host (v2)** — planned companion upgrade running the actual
Grayjay YouTube plugin (AGPL JS fetched at runtime, not vendored) instead of
yt-dlp, per grayjay-youtube-source.md. Not built yet; v1 is yt-dlp.

## Resource display honesty

Browsers expose **no true CPU/GPU %**. The monitor shows proxies, labeled as
such: JS heap (`performance.memory`), storage estimate (disk), hardware
concurrency (thread count), segment DSP/inference/sleep timings, frame rate.
Anything claiming exact CPU/GPU % in a web page is making it up.
