# Inspiration: 20 repos to copy/learn from

Researched 2026-12-23 for Jon's out-of-pitch feature wave: search autocomplete,
separate Audio Library page (≠ Studio, ≠ Model Library), slider reset,
mute/unmute + detach/attach stem levels, more models, faster/lighter
separation ("generation") with a heaviness setting, CPU/RAM/GPU/disk monitor,
customization + settings export/import, presets export/import, MP3/M4A/Opus
export, log export/copy with selectable sections, UI/UX + 3D/animations/
visual-DJ, settings split by type + searchable (Pioneer-style).

Stars/license verified via GitHub API 2026-12-23. License `NOASSERTION`
= no SPDX license detected — learn UX/architecture, do not copy code/assets.
Reuse context: `docs/research/relevant-repos.xlsx` (50 repos) and
`docs/research/model-catalog.md`.

## Table

| # | Repo | Stars | License | Type | Copy for out-of-pitch |
|---|------|------:|---------|------|------------------------|
| 1 | [nomadkaraoke/python-audio-separator](https://github.com/nomadkaraoke/python-audio-separator) | 1,586 | MIT | Python pkg/CLI | Model-zoo packaging, per-model params, companion engine |
| 2 | [Anjok07/ultimatevocalremovergui](https://github.com/Anjok07/ultimatevocalremovergui) | 28,248 | NOASSERTION | Desktop GUI | Model picker UX, settings/presets, batch queue |
| 3 | [stemrollerapp/stemroller](https://github.com/stemrollerapp/stemroller) | 3,208 | NOASSERTION | Svelte app | Simplest stem UX: drop → stems → mixer |
| 4 | [katspaugh/wavesurfer.js](https://github.com/katspaugh/wavesurfer.js) | 10,515 | BSD-3 | TS library | Waveforms, regions, timeline, spectrogram |
| 5 | [naomiaro/waveform-playlist](https://github.com/naomiaro/waveform-playlist) | 1,708 | MIT | TS multitrack | Multitrack mixer: mute/solo, fades, cues, detach |
| 6 | [Tonejs/Tone.js](https://github.com/Tonejs/Tone.js) | 15,127 | MIT | Web Audio framework | Player/channel graph, meters, effects, scheduling |
| 7 | [ffmpegwasm/ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) | 18,075 | MIT | WASM | MP3/M4A/Opus export in-browser |
| 8 | [huggingface/transformers.js](https://github.com/huggingface/transformers.js) | 16,525 | Apache-2.0 | JS ML | WebGPU/WASM loading, caching, progress, dtype choice |
| 9 | [mixxxdj/mixxx](https://github.com/mixxxdj/mixxx) | 7,584 | NOASSERTION | C++ DJ app | DJ decks, EQ, crossfader, library, skins/themes |
| 10 | [captbaritone/webamp](https://github.com/captbaritone/webamp) | 11,412 | MIT | TS app | Skins/customization, playlist/library, visualizer |
| 11 | [jberg/butterchurn](https://github.com/jberg/butterchurn) | 2,023 | MIT | WebGL | MilkDrop visual-DJ presets |
| 12 | [hvianna/audioMotion-analyzer](https://github.com/hvianna/audioMotion-analyzer) | 988 | AGPL-3.0 | JS module | Spectrum analyzer (learn only; AGPL) |
| 13 | [mrdoob/three.js](https://github.com/mrdoob/three.js) | 122,206 | MIT | 3D library | 3D stem visualizer, animations |
| 14 | [goldfire/howler.js](https://github.com/goldfire/howler.js) | 25,504 | MIT | JS audio | Robust playback, sprites, spatial, codec fallback |
| 15 | [vite-pwa/vite-plugin-pwa](https://github.com/vite-pwa/vite-plugin-pwa) | 4,332 | MIT | Vite plugin | Proper SW updates, offline, install prompts |
| 16 | [GoogleChrome/workbox](https://github.com/GoogleChrome/workbox) | 13,091 | MIT | PWA libs | Runtime caching strategies, background sync |
| 17 | [dexie/Dexie.js](https://github.com/dexie/Dexie.js) | 14,720 | Apache-2.0 | IndexedDB | Audio Library DB: songs, stems, presets, settings |
| 18 | [facebookresearch/demucs](https://github.com/facebookresearch/demucs) | 10,458 | MIT* | Python ML | HTDemucs engine (*weights scientific-only, see model-catalog) |
| 19 | [deezer/spleeter](https://github.com/deezer/spleeter) | 28,581 | MIT | Python ML | Fast/light separation tier, 2/4/5-stem |
| 20 | [yt-dlp/yt-dlp](https://github.com/yt-dlp/yt-dlp) | 217,733 | Unlicense | CLI | Search autocomplete source (`ytsearch`), formats, chunked download |

## Per-repo: what to copy/learn, mapped to features

### Separation engines + model library
1. **python-audio-separator** — the model-zoo pattern: one registry entry per
   model (arch, files, params like segment size/overlap, stems), download on
   demand, same API for CLI/companion. Copy for: more models (MDX23C,
   RoFormer variants) in companion, heaviness presets = segment/overlap/dtype
   bundles. MIT: code reuse OK with attribution.
2. **UVR GUI** — learn UX only (no license): model dropdown grouped by arch,
   per-model advanced settings remembered, ensemble mode, batch queue with
   progress + ETA, output-format picker. Map to: settings split by type,
   presets, export formats.
3. **Stemroller** — learn UX only: minimal 3-step flow and stem cards with
   solo/mute/volume. Map to: Studio simplification, mixer detach (pop a stem
   card into its own floating panel = Stemroller-style card, movable).
18. **Demucs** — HTDemucs architecture/params (segment, overlap, shifts);
    `shifts` is exactly a quality↔speed knob for the heaviness setting.
    Weights license-blocked (scientific-only) — catalog/companion-personal only.
19. **Spleeter** — the "light" tier: fastest model, small segments; default
    when heaviness = Light so the phone stays usable.

### Mixer / waveform / DJ UI
4. **wavesurfer.js** — BSD-3, dependency candidate: per-stem waveform,
   regions (loop a section), timeline ruler, spectrogram plugin. Replaces
   blank stem rows; waveform peaks computed once and cached in Dexie.
5. **waveform-playlist** — MIT multitrack: mute/solo per track, gain fades,
   cue points, track shifting. Direct model for mute/unmute + detach/attach
   levels (detached = track pulled out of the shared transport, own playhead).
6. **Tone.js** — MIT: `Tone.Channel` per stem (volume/pan/mute/solo),
   `Tone.Meter` for level meters, effects chain for pitch/EQ, Transport for
   sample-accurate sync. Architecture to copy even if not adopted wholesale.
9. **Mixxx** — learn UX only (GPL/no SPDX): two-deck DJ layout, EQ knobs,
   crossfader between stems/original, library with search+tags, skins.
   Map to: visual-DJ mode, Audio Library search/autocomplete, themes.
10. **Webamp** — MIT: skin system (customization), playlist/library windows,
    MilkDrop visualizer integration, keyboard shortcuts. Map to: customizable
    layout/themes, detachable panels (window manager pattern).
14. **howler.js** — MIT: codec fallback + HTML5/WebAudio dual path; useful
    for Opus/M4A playback quirks across Chrome/Firefox.

### Visuals / 3D / animation
11. **Butterchurn** — MIT WebGL MilkDrop: preset-driven visual-DJ background
    reacting to the mix; presets are JSON = export/import-friendly.
12. **audioMotion-analyzer** — AGPL: learn the spectrum/peak UX, reimplement
    with AnalyserNode; do not copy code into the PWA.
13. **three.js** — MIT: 3D stem orbs/bars whose height/color = stem level,
    orbit on touch; keep behind a settings toggle + heaviness gate (GPU cost).

### Performance / heaviness / resource monitor
8. **transformers.js** — Apache-2.0: device/dtype selection (webgpu/wasm,
    fp16/q8), progress callbacks, Cache-API model caching. Map to heaviness
    setting: Light = WASM 1-thread + small segments + yield between segments;
    Balanced = WebGPU; Max = WebGPU + larger overlap/shifts. Also the pattern
    for "3× faster at slightly lower quality": fp16→q8, overlap 1s→0.25s,
    segment hop ↑, skip spectrogram ceiling bins.
   Resource monitor itself: no repo gives CPU/GPU% in a browser — build from
   `performance.memory` (Chrome), `navigator.storage.estimate()` (disk),
   `navigator.hardwareConcurrency`, frame-time/longtask observers, and
   inference segment timing as a GPU-load proxy. Label proxies honestly.

### Export formats / presets / settings
7. **ffmpeg.wasm** — MIT (core LGPL/GPL depending build — check core flavor):
    MP3 (libmp3lame), M4A (aac), Opus (libopus) export in a worker; lazy-load
    ~30 MB core only on first export, cache in OPFS. Alternative: native
    `MediaRecorder` Opus/WebM (no MP3/M4A) — ffmpeg.wasm is the full answer.
2/10. **UVR + Webamp** — preset files as JSON (model + pitch/gain/mute per
    stem + theme), settings export/import = one versioned JSON with sections
    (audio, models, UI, performance, logs) matching the split-settings UI.
17. **Dexie** — Apache-2.0: Audio Library as its own page backed by IndexedDB
    (songs, stems, waveforms, presets, settings history), live queries for
    instant search/autocomplete over titles/tags.

### PWA shell / search
15. **vite-plugin-pwa** + 16. **Workbox** — MIT: replace hand-rolled SW with
    generated precache + runtime cache, update-available prompt (fixes stale
    bundle bugs), offline Audio Library.
20. **yt-dlp** — companion search autocomplete: debounce keystrokes →
    `ytsearch5:` flat results (title/channel/thumb) as dropdown; also
    `--http-chunk-size` already adopted for download speed.

## Suggested adoption order
1. Dexie Audio Library page + search autocomplete (yt-dlp companion).
2. Mixer v2: wavesurfer waveforms + Tone-style channel graph, mute/solo/
   detach, slider reset (double-tap / reset button per stem + all).
3. Heaviness setting + segment-yielding + resource monitor overlay.
4. ffmpeg.wasm export (MP3/M4A/Opus) + presets/settings JSON export-import.
5. Visual-DJ: Butterchurn background + three.js stem scene, settings-gated.
6. vite-plugin-pwa/Workbox SW migration; more companion models via
   python-audio-separator pattern.
