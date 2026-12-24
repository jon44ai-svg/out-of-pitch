# out-of-pitch roadmap — Jon's ranking

Ranked by Jon 2026-12-24 00:20 IST (drag-reranked from Quill's proposed
order; Jon's order is the source of truth). Speed bundle shipped v0.7.20 (companion-native Spleeter, thread caps, actual-provider logging) after Jon measured ~10 min/song at wasmThreads=1. Shipped since the ranking
was proposed: **music player** (v0.7.13 — seek, pause/stop, -10s/+10s,
loop, Original/Stems preview, Songs-tab Preview, Media Session so the
phone's music player / lock-screen controls stay in sync) and
**APK auto-release** (v0.7.12 — every version published to GitHub
Releases as `out-of-pitch-v<version>.apk`).

| # | Feature | Notes |
|---|---|---|
| 1 | Worker-thread separation | **Shipped v0.7.15** — dedicated module worker, transferables, checkpoint ack, soft+hard cancel, main-thread fallback; phone responsiveness/cancel/resume retest pending |
| 2 | Native ORT in APK | Capacitor + onnxruntime-android tensor bridge, A/B timing vs companion; arm64-only ABI filter to shrink the APK |
| 3 | Quality tier: RoFormer / HTDemucs | **#3a shipped v0.7.16** — HTDemucs single via companion (allowlist, heaviness shifts, first-run ~80 MB on companion, scientific-only label kept); **#3b shipped v0.7.24** — companion job API (progress/cancel/queue/TTL) + Mel-Band Kim MIT ckpt (~913 MB first run, est. 10-15 min eco, overlap 2/4/8); on-phone run unverified; BS-RoFormer viperx skipped (unlicensed) |
| 4 | Waveform + loop region | **Shipped v0.7.17** — canvas peaks per stem + original (OPFS-cached), drag-select/edge-adjust/tap-seek/double-tap-clear, Set A/B + Loop region toggle, synced playheads; plus native-app wording in the APK |
| 5 | Project save/load | **Shipped v0.7.18** — Save/Update project under the mixer, stems as 16-bit WAV in OPFS projects/<id>/ with size shown, mixer + loop region in meta index; Projects list in Songs tab (Load/Delete), original restored from Saved songs or stems-only with honest status; phone round-trip retest pending |
| 6 | Companion auto-discovery / embedded | **Discovery shipped v0.7.19** — configured URL + loopback 8787-8790 probed in parallel on start / Settings Find companion, identity-checked, found URL persists; plus APK self-update offer from GitHub Releases and clean model-size text. **#6b embedded companion in APK pending** (Termux RUN_COMMAND / native work) |
| 7 | Key/BPM, auto-transpose, tempo | **Shipped v0.7.22** — pure-TS analysis (spectral-flux autocorr BPM 60-180 + chroma/Krumhansl-Schmuckler key, confidence-labeled, auto on song load, cached per song), target-key picker transposing all stems by shortest path (global offset, per-stem pitch kept, mode-change warned), tempo 0.5-1.5x pitch-preserved phase-vocoder render (preview + exports, loop/seek in song seconds); persisted in projects |
| 8 | MDX variants + KARA_2 | **Shipped v0.7.23** — parameterised MDX engine (n_fft/dim_f/dim_t/compensate/primary+residual stems): Inst HQ 3 instrumental-first (6144/3072, 66,759,214 B), Kim Vocal 2 clean vocals (7680/3072), KARA 2 lead/backing vocals (5120/2048, 52,786,726 B); all sha256-pinned + graph-smoked, browser worker + companion-native (mdx_separate.py, no torch), picker grouped by purpose. Inst_Main/MDX23C cut (unverified compensate / no ONNX). Kim/KARA no per-file license: download-on-demand + credit |
| 9 | Real-time pitch preview | **Shipped v0.7.25** — fast OLA granular preview window (12 s around playhead, 60 ms debounce, crossfade swap, windows chain) while dragging; full phase-vocoder render in a dedicated worker crossfades in when ready; honest fast-preview status |
| 10 | Rubber Band pitch | Replace phase vocoder; GPL/commercial license decision required |
| 11 | Batch queue | **Shipped v0.7.26** — Songs tab queue (per-song Queue / Queue all, model + route auto/companion/this-device pickers), sequential processing through companion job API / worker / local, per-item queued/running %/done/failed+reason, cancel item/all, results auto-saved as projects, queue metadata persisted (interrupted item restarts honestly), plugged-in note |
| 12 | Solo/pan/EQ mixer | **Shipped v0.7.25** — per-stem solo (was missing), pan (StereoPanner, equal-power, center unity) + 3-band EQ (200 Hz/1 kHz/4 kHz biquads ±12 dB), live node-param updates while playing, export mix/stem includes pan/EQ/gain via offline DSP, persisted in projects + presets |
| 13 | Model A/B + ensemble | **Shipped v0.7.27** — Separate as B with a second model, A/B/Ensemble preview toggle keeping position (player bar + Studio), gain-aligned ensemble average of matching stems (unmatched reported), Keep A/B/Use ensemble, both sets saved in project (bstem WAVs) |
| 14 | ZIP/share export | **Shipped v0.7.26** — store-method ZIP writer (CRC32, no dep): mix.wav + stems/*.wav (pitch/gain/pan/EQ applied) + project.json, from Studio mixer and per saved project; Web Share file when available, download fallback; Share buttons for single stem + mix WAV |
| 15 | Lyrics karaoke | Synced lyrics over the vocal stem |
| 16 | Voice conversion | RVC / Seed-VC tier (companion; license flags apply) |
| 17 | Cleanup models | **Shipped v0.7.27 (companion)** — FoxJoy VR models via audio-separator allowlist: DeNoise-Lite (~18 MB), DeEcho-DeReverb (~224 MB), De-Echo-Aggressive (~127 MB), heaviness = VR aggression, stem aliases; verified filenames/sha256 in audio-separator checksums, exact bytes unverified, no per-file license (download-on-demand + credit). DeepFilterNet3 catalogued only (MIT/Apache, no Android wheel, needs new browser DSP). Declip/Reverb-HQ browser cut (params unverified) |
| 18 | Storage manager | **Shipped v0.7.27** — Settings → Storage: measured OPFS by category (models/songs/projects/peaks/checkpoints/other), per-model/song/project delete with confirm, clear waveform cache/checkpoints/app caches, navigator.storage.estimate quota |
| 19 | Cloud sync | Projects/settings across devices (BYOK keys never synced) |
| 20 | Shortcuts / MIDI | Keyboard shortcuts, MIDI controller mapping for the mixer |
