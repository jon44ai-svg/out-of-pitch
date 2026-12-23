# out-of-pitch feature status — 2026-12-23 15:23 IST

| # | Feature | Status | % |
|---|---|---|---|
| 1 | Search autocomplete | companion endpoint done, UI wiring in progress | 60 |
| 2 | Audio library separate page (Songs tab, separate from Models) | tab added, page in progress | 50 |
| 3 | Reset sliders (per-stem + all) | done in mixer code, untested | 80 |
| 4 | More models supported | catalog + Spleeter4/MDX runnable; Mel-Band/HTDemucs pending | 40 |
| 5 | Why step-4 generation slow | diagnosed: main-thread DSP + MDX Bluestein + 1-thread WASM (docs/research/perf-3x-plan.md) | 100 |
| 6 | Mute/unmute + detach/attach levels | done in mixer code, untested | 80 |
| 7 | Customization export/import settings | in progress | 30 |
| 8 | Presets export/import | done in mixer code, untested | 80 |
| 9 | MP3/M4A/Opus export | in progress (MediaRecorder) | 30 |
| 10 | Export logs / copy clipboard, selectable sections | in progress | 30 |
| 11 | Generation 3x faster | plan done; eco overlap/yield landed; worker+WASM FFT next wave | 35 |
| 12 | Heaviness choice (eco/balanced/max) | setting + engine wiring done | 70 |
| 13 | CPU/RAM/GPU/disk usage display | in progress (browser proxies, labeled) | 30 |
| 14 | UI/UX + 3D animations + visual DJ | in progress | 30 |
| 15 | Customizable settings, categorized + search | in progress | 30 |
| 16 | 20 inspiration repos | done: docs/research/inspiration-20-repos.md | 100 |
| 17 | Medium articles lessons | done: docs/research/medium-lessons.md | 100 |
| 18 | Sorted explainable research files + zip export | files done, zip at end | 70 |
