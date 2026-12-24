# Embedded companion in the APK (#6b) — assessment

Date: 2026-12-24. Question: can the APK do the companion's YouTube job
(search, format list with bitrates, audio download) itself, so Jon does
not need Termux running? Assessment only — no code shipped with this doc.

Current state: YouTube goes through the Termux companion
(`companion/server.mjs`, yt-dlp on PATH, binds 127.0.0.1:8787; discovery
shipped v0.7.19). The companion also does heavy separation (HTDemucs,
Mel-Band, MDX/SCNet/Spleeter native) — that part is **not** embeddable
short of shipping torch, and native ORT in the APK (slices 1–3:
Spleeter/MDX/SCNet) already covers the fast local tier. So #6b is really
"embedded YouTube source", not "embedded companion" wholesale.

APK today: ~23.6 MB (arm64-only, mostly ONNX Runtime). minSdk 26.

## Options

### A. youtubedl-android (yausername) — bundled Python + yt-dlp

- Maven: `io.github.junkfood02.youtubedl-android:library` (+ `:ffmpeg`,
  `:aria2c` optional). Bundles Python (3.8 in older releases, 3.12 in
  0.18.x), lazy-extractors yt-dlp, QuickJS for EJS challenge solving;
  yt-dlp self-updates in-app (`UpdateChannel.STABLE`) — the update
  channel problem is solved upstream.
- Size: Python zip ~14.3 MB + FFmpeg zip ~35.6 MB per ABI (measured in
  a 2026 downstream app; arm64 APK 55–66 MB total vs <1 MB app code).
  We do not need FFmpeg: audio-only download, no merge/extract-audio —
  decode opus/m4a with Web Audio / MediaCodec. Library-only estimate
  **+15–20 MB → APK ~39–44 MB**. First run unpacks ~42 MB uncompressed
  to filesDir; probe does not need FFmpeg init (skip it).
- License: **GPL-3.0** (library), yt-dlp Unlicense, Python PSF.
  Linking it makes the distributed APK GPL-3.0 — repo is public and
  sideload-only today, but this is a real decision for Jon, same class
  as the Rubber Band GPL call. Source offer = the public repo.
- Speed: Python cold start ~1 s; YouTube probe reported 15–22 s in a
  2026 downstream issue due to uncached QuickJS EJS (n-challenge)
  solving per invocation, plus re-probe on download. Mitigations:
  cache format list per video (we already cache in UI flow), download
  by format id without re-probing where possible, show honest
  "resolving…" progress. Companion yt-dlp on Termux has the same EJS
  cost class — not a regression vs today, just visible in-app.
- Coverage: all yt-dlp sites, search (`ytsearch`), format/bitrate list
  identical to companion output — the existing YouTube UI maps 1:1.
- Risk: Python 3.8 EOL in old versions (pin ≥0.18), native lib
  extraction + W^X on Android 15 (library handles it; verify on
  realme), GPL decision.

### B. NewPipeExtractor (TeamNewPipe) — pure Java

- JitPack `com.github.teamnewpipe:NewPipeExtractor`, GPL-3.0, actively
  maintained (commits Dec 2026), YouTube/SoundCloud/Bandcamp/PeerTube/
  media.ccc.de. Core-library desugaring needed below minSdk 33
  (we are 26 — add `desugar_jdk_libs_nio`).
- Size: Java only, **+1–3 MB** — by far the smallest. No Python, no
  FFmpeg, no unpack step. Audio streams (opus/m4a itags) with bitrates
  are exposed; download is a plain HTTPS fetch we write ourselves
  (chunked, like companion's anti-throttle `--http-chunk-size` trick —
  verify googlevideo throttling behavior from the app process).
- License: GPL-3.0, same decision as A.
- Coverage: YouTube-first (what Jon uses), but no yt-dlp long tail;
  search + formats exist but shapes differ from yt-dlp JSON — new
  mapping layer + tests. Extractor breakage cadence is NewPipe's
  release cadence; updating = new APK release (our self-update offer
  makes this tolerable, ~1.5 min ship pipeline).
- Risk: JitPack supply chain (pin version + checksum), desugaring
  build changes, SABR/PO-token shifts hit extractor and yt-dlp alike.

### C. Chaquopy — embed CPython, pip-install yt-dlp

- Chaquopy plugin embeds Python 3.12/3.13, pip requirements at build
  time. yt-dlp is pure Python (Unlicense) — **no GPL library** if we
  write our own thin Java↔Python bridge. Size: Python runtime
  ~15–25 MB arm64 depending on stdlib trimming → APK ~40–48 MB.
- License: Chaquopy itself is MIT-licensed open source (BeeWare-adjacent
  history aside, current Chaquopy is MIT). Cleanest license story.
- Cost: we own the integration — yt-dlp update channel (download new
  zipapp into filesDir, verify), EJS challenge solving needs a JS
  runtime yt-dlp can call (QuickJS binary we would bundle ourselves,
  +~1 MB, MIT), stdout/progress parsing, Python startup per job.
  Est. 2–3× the integration work of A for the same runtime behavior.
- Risk: Chaquopy + Capacitor/Gradle version friction, stdlib gaps
  (ssl/certifi), nobody upstream fixing Android-specific breakage.

### D. Grayjay YouTube plugin hosted in-app

- Already researched (grayjay-youtube-source.md): 4.3 MB JS against
  host globals, sync HTTP, FUTO solver services dependency. In the APK
  a Java host shim is more plausible than in a browser, but it is the
  most custom code of all options and ties us to FUTO's solver uptime
  and plugin license terms. Not recommended as #6b; Jon's Grayjay fork
  already covers that source on the phone.

### E. Termux RUN_COMMAND (no embedding)

- eDroid already holds `com.termux.permission.RUN_COMMAND`; out-of-pitch
  could request it and auto-start the companion. Zero size, but adds a
  permission, Termux must be installed/configured (`allow-external-apps`),
  and Android background-start limits make it flaky. Good stopgap,
  not an embedded companion.

## Verdict

**Spike B (NewPipeExtractor) first** if the GPL-3.0 APK decision is
acceptable: smallest (+1–3 MB), no Python runtime, YouTube search +
audio formats are exactly the companion features Jon uses, and our
release pipeline makes extractor updates cheap. Fall back to **A
(youtubedl-android, library only, no FFmpeg)** if extractor format
coverage/bitrate fidelity or download throttling disappoints — it is
the proven path (Seal and many downloaders) at +15–20 MB. Choose **C
(Chaquopy)** only if GPL is a hard no and Jon still wants in-APK
YouTube; budget 2–3× integration time. Companion stays for quality
separation (HTDemucs/Mel-Band) regardless; embedded source replaces
only the YouTube leg, and discovery/routing already prefers companion
when present — embedded becomes the no-companion fallback, never a
silent downgrade (status line says which source resolved the song).

## Spike plan (B, est. agent minutes)

1. Branch spike: JitPack dep pinned + desugaring, `YoutubeSourcePlugin`
   Capacitor plugin: `search(query)`, `formats(url)`, `download(url,
   formatId)` → file in filesDir, progress events, cancel. (60–90)
2. Map extractor streams to existing YouTube UI shapes (bitrate, codec,
   sample rate honesty: opus 48k / AAC 44.1k inference as companion).
   Chunked download with resume + speed/ETA like companion. (45–60)
3. Routing: APK + no companion found → embedded; companion found →
   companion (quality separation unchanged); explicit setting to force
   either. Log source per download. (30)
4. On-device gate (Jon, ~10 min): search + format list + download
   3 songs on realme, compare bitrates/times vs companion; APK size
   delta measured in CI. Ship only if download ≥ companion speed and
   formats match; else pivot to A with the same plugin interface.
5. License: add GPL-3.0 notice + source link in Settings/About and
   repo LICENSE note before any release containing the extractor.

Total to shipped: ~3–4 h agent + Jon's GPL decision + 10 min device test.
