# out-of-pitch feature status — updated 2026-12-24 IST (v0.7.23 roadmap #8 MDX variants + KARA_2; v0.7.22 key/BPM/tempo; v0.7.21 Voc_FT_4x + COI; v0.7.20 speed bundle; v0.7.19 companion discovery + self-update; v0.7.18 projects; v0.7.17 waveform; v0.7.16 HTDemucs; v0.7.15 worker)

| # | Feature | Status | % |
|---|---|---|---|
| 1 | Search autocomplete | companion /youtube/suggest + debounced UI; needs companion update on phone | 90 |
| 2 | Audio library separate page | Songs tab, separate from Models tab, search/select/delete | 100 |
| 3 | Reset sliders | per-stem Reset + Reset all | 100 |
| 4 | More models | +8 catalogued; SCNet + SCNet-large engines wired v0.7.0 (Option A), MDX variants + KARA_2 wired v0.7.23 (Inst HQ 3, Kim Vocal 2, lead/backing) | 70 |
| 5 | Why step-4 slow | diagnosed: main-thread DSP, MDX Bluestein, 1-thread WASM — perf-3x-plan.md | 100 |
| 6 | Mute/unmute + detach/attach | in mixer; detached excluded from play/mix | 100 |
| 7 | Customization export/import settings | Settings > Export | 100 |
| 8 | Presets export/import | mixer preset JSON | 100 |
| 9 | MP3/M4A/Opus export | MediaRecorder realtime encode, WAV fallback if unsupported | 85 |
| 10 | Logs export/copy, selectable sections | Settings > Logs, 6 sections | 100 |
| 11 | Generation 3x faster | eco overlap/yield + worker-thread separation landed (v0.7.15); WASM FFT/coi still planned (perf-3x-plan.md) | 55 |
| 12 | Heaviness choice | eco/balanced/max setting wired to engine | 90 |
| 13 | CPU/RAM/GPU/disk display | resource monitor (browser proxies, labeled honest) | 80 |
| 14 | UI/UX 3D animations visual DJ | visualizer canvas, card animations, accent color, toggles | 75 |
| 15 | Settings categorized + search | 5 groups + search filter | 100 |
| 16 | 20 inspiration repos | inspiration-20-repos.md | 100 |
| 17 | Medium articles | medium-lessons.md (9 sources) | 100 |
| 18 | Sorted research files + zip | README index + GLOSSARY + zip attached in chat | 100 |

Tests: 238 passing (unit/integration/e2e/perf/regression/features/worker/player/companion-quality/waveform/projects).
Next wave: roadmap #2 native ORT APK, #3b Mel-Band Kim (needs companion job API), #6b embedded companion in APK, Phone tests pending: project save/load round-trip after app restart, waveform drag/loop + native wording in APK, HTDemucs companion run (demucs import + timing/RAM), worker separation responsiveness/cancel/resume, player Media Session, SCNet eco.
| 19 | Companion downloads Android/iPhone/computer | YouTube tab download box | 100 |
| 20 | Native Android (Capacitor, not RN) | android/ project + CI APK workflow | 80 |
| 21 | Local vs native companion compute choice | Settings picker + /capabilities + /separate; SCNet native in Termux companion via onnxruntime (bug #7, v0.7.1), browser fallback | 95 |
| 22 | Music player | sticky player bar (all tabs): play/pause/stop, seek slider + times, -10s/+10s, loop, Original/Stems preview switching at same position, Songs-tab Preview, mixer edits live-apply; Media Session metadata/playbackState/position + phone lock-screen/notification controls (play/pause/stop/seek) | 90 |
| 23 | APK auto-release | Android CI publishes every version to GitHub Releases as out-of-pitch-v<version>.apk (first: v0.7.12) | 100 |
| 24 | Worker-thread separation | Spleeter/MDX/SCNet in dedicated module worker (transferable PCM/stems/checkpoints, checkpoint ack backpressure, soft+hard cancel, watchdog, main-thread fallback with honest status, OPFS model read in worker); UI/player responsive during separation | 90 |
| 25 | Quality tier: HTDemucs via companion | roadmap #3a: picker group "Companion quality", companion allowlist (htdemucs.yaml, --demucs_shifts 1/2/4 by heaviness), /capabilities qualityModels first-run download state, no silent local fallback; weights scientific-use-only, downloaded by audio-separator on Jon's companion (~80 MB first run), never bundled | 80 |
| 26 | Companion auto-detect (APK) | start-up /health probe (1.5 s, non-blocking, logged): reachable + no explicit compute-mode choice -> auto-switch to companion with status; explicit local never overridden; Settings shows connected/version or start hint; Android networkSecurityConfig permits cleartext to localhost/127.0.0.1 only | 85 |
| 27 | Stable APK signing | one keystore signs debug+release from v0.7.16 (cert SHA-256 F4:F0:76:B8:...:EE:0F); PAT cannot write Actions secrets (403) so keystore+password are in the public repo -- personal sideload only, rotate later (android/signing/README.md); Jon uninstalls old APK once, then in-place updates | 85 |
| 26 | Waveform + loop region | roadmap #4: canvas peaks (2000 buckets, chunked compute, OPFS cache for original, in-memory stems), player-bar waveform drag-select/edge-adjust/tap-seek/double-tap-clear + Set A/B/Loop region/Clear, per-stem tap-seek waveforms with synced playhead/region, source-duration region wrap in PlayerEngine; native-app wording in APK (Capacitor detection) vs browser wording in PWA | 90 |
| 28 | Project save/load | roadmap #5: Save/Update project under the mixer (name defaults to song title), stems as 16-bit WAV in OPFS projects/<id>/ (~42 MB per 4-stem 4-min project, size shown), meta index with song/model identity, per-stem semitones/gain/mute/detach, loop region, timestamps; Projects list in Songs tab (date/model/size, Load/Delete with confirm); load restores original from Saved songs when present, else stems-only with Original disabled + honest status; no-OPFS disables saving, quota errors surfaced loud | 90 |
| 29 | Companion auto-discovery + self-update + clean sizes | roadmap #6: start-up/Settings discovery probes configured URL + 127.0.0.1/localhost:8787-8790 in parallel (service-identity checked), found URL persists, explicit local kept, Settings Find companion + found/not-found line; APK self-update offer on start from GitHub Releases (dismissible per version, Update opens APK asset, in-place via stable signing, no new permission), Settings Check for updates (PWA links release page, SW banner updates web); model sizes one clean number everywhere, provenance notes (HF listing/unverified/sha256/perf.json/OPFS) out of UI | 85 |
| 30 | Speed bundle: companion Spleeter + thread caps + provider truth | Spleeter 2/4-stem native in companion (spleeter_separate.py, ORT XNNPACK->CPU, threads eco2/balanced4/max6, model-id routing, first-run download cached, meta provider/threads/ms-per-segment in status+log, local fallback with reason); companion thread caps 4 (OMP/MKL env, SCNet ORT 8->4); browser actual-provider logging (WebGPU alone first, failure reason, status "on this device (WebGPU/WASM, 1 thread — companion is faster)", segmentMsMedian log); native-UI audit leftovers (color swatch, search clear-x, placeholder, overscroll, thumbnail callout, spinners, textarea resize, scrollbars, dead select CSS) | 85 |
| 31 | Key/BPM + auto-transpose + tempo | roadmap #7: src/audio/analyze.ts (one STFT pass, 90 s cap, BPM spectral-flux autocorrelation with tempo prior + harmonic support, key chroma vs Krumhansl-Schmuckler profiles, confidence honesty, silence/short -> nulls); Studio music-tools card (auto-analyze on song load, per-song localStorage cache, Re-analyze); target-key picker (24 keys grouped) sets global transpose offset added to per-stem pitch (shortest path ±6, major/minor-change + large-shift warnings, reset); tempo 0.5-1.5x via phase-vocoder time-stretch render cached per stem/original, PlayerEngine rate clock in song seconds (loop region/seek/Media Session rate correct, pre-stretched buffers play at rate 1); exports include transpose+tempo; analysis/transpose/tempo persist in projects | 90 |
