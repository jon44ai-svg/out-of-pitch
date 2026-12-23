# Web Worker separation architecture — implementation plan

Date: 2026-12-23. Scope: move stem separation (DSP + ONNX Runtime Web
inference) off the main thread in out-of-pitch, so the UI/phone stays
usable during generation and the heaviness tiers get real teeth.
Companion doc: `docs/research/perf-3x-plan.md` (diagnosis + tier table).
All speedup figures are **estimates** unless marked measured.

## Current state (what we are moving)

- `App.runSeparation` (`src/ui/app.ts`) calls
  `ENGINE_FACTORIES[model.engine](model, this.store)` then
  `engine.separate(source.pcm, sampleRate, onProgress, abort.signal,
  { heaviness })` — all on the main thread.
- Engines (`src/engines/{spleeter,mdx}.ts`) are already DOM-free:
  STFT/iSTFT/masking from `src/audio/stft.ts`, inference via
  `src/engines/ort.ts` (`loadOrt` CDN import, `createSession`,
  `runModel`, and the bug-#5 `runSerialized` promise queue).
- `SegmentedEngine` (`src/engines/engine.ts`) drives overlapping
  segments; heaviness today = eco halves overlap + 30 ms yield,
  balanced 0 ms yield, max no yield. A `setTimeout` yield on the main
  thread does **not** unpin it — the synchronous DSP between yields
  still blocks taps/scroll/progress for seconds (perf-3x-plan TL;DR #1).
- Model bytes: `ModelStore.readFile` reads OPFS
  (`navigator.storage.getDirectory()`) with an in-memory `Map`
  fallback when OPFS is unavailable (`src/storage/modelStore.ts`).
- Capabilities (`src/runtime/capabilities.ts`): WebGPU if
  `navigator.gpu`, WASM threads = min(4, cores) only when
  cross-origin isolated, else 1. GitHub Pages sets no COOP/COEP.
- Service worker: hand-rolled `public/sw.js` (cache `out-of-pitch-v7`),
  registered in `src/main.ts`, network-first shell (bug #5 lesson:
  stale shell = fixed bugs look broken).

The good news: the engine layer needs almost no changes. This is a
transport + lifecycle job, not a DSP rewrite.

## Target architecture

```
┌──────────────────────────── main thread ────────────────────────────┐
│ App (UI, tabs, mixer)                                               │
│  └─ WorkerEngineClient  implements SeparationEngine (same contract) │
│       ├─ owns Worker, job ids, progress callback, AbortSignal→msg   │
│       ├─ visibility/battery watcher → {type:"throttle"} messages    │
│       └─ fallback: in-process engine if Worker unavailable          │
└──────────────┬──────────────────────────────────────────────────────┘
               │ postMessage, transferable ArrayBuffers
┌──────────────▼──────────────── worker ──────────────────────────────┐
│ separation.worker.ts                                                │
│  ├─ ENGINE_FACTORIES (spleeter/mdx) — unchanged engine code         │
│  ├─ ort.ts — ORT WebGPU/WASM session, runSerialized queue            │
│  ├─ OPFS read of model files (navigator.storage works in workers)   │
│  └─ SegmentedEngine duty-cycle sleep between segments               │
└─────────────────────────────────────────────────────────────────────┘
```

One dedicated worker, one job at a time (matches today's re-entry
guard and the ORT serialized queue). No worker pool: inference is
GPU/serialized anyway, and a pool multiplies model/session memory.

### Why a worker helps even at ~1× wall-clock

- **Responsiveness (est. 10× perceived):** progress text, Cancel tap,
  tab switches, scrolling, and other apps stop competing with
  synchronous JS DSP on the UI thread. This is the direct fix for
  "using ~90% of my compute, can't use the phone".
- **Heaviness becomes enforceable:** duty-cycle sleep in the worker
  genuinely idles a core; on the main thread it just delays the next
  UI-blocking burst.
- **Cancel becomes reliable:** a Cancel tap is processed immediately
  (today it queues behind seconds of DSP), and hard-cancel via
  `worker.terminate()` + respawn is available as a last resort.
- Wall-clock alone: est. 0.95–1.05× (same code, same ORT; small
  postMessage/transfer overhead, possibly slightly better from no
  compositor contention). The 3× comes from stacking worker +
  residual iSTFT + WASM FFT + overlap tiers (perf-3x-plan combined
  estimate: MDX 25–45 → 6–12 min, Spleeter 4–8 → 2–4 min per 4-min
  song, phone browser). Do not sell the worker step itself as 3×.

## Message protocol

New file `src/engines/worker-protocol.ts` — types only, imported by
both sides so the contract can't drift:

```ts
export type Heaviness = "eco" | "balanced" | "max";

export interface SeparateRequest {
  type: "separate";
  jobId: number;
  model: AudioModel;          // catalog row (files, stems, engine key)
  sampleRate: number;
  pcm: ArrayBuffer;           // transferred, see ownership below
  heaviness: Heaviness;
  // Only when OPFS unavailable on main side (memory fallback store):
  modelBytes?: Record<string, ArrayBuffer>; // transferred
}
export type WorkerRequest =
  | SeparateRequest
  | { type: "cancel"; jobId: number }
  | { type: "throttle"; paused: boolean }        // hidden tab / low battery
  | { type: "dispose" };

export type WorkerEvent =
  | { type: "progress"; jobId: number; fraction: number;
      segment: number; segments: number;
      dspMs: number; inferMs: number; sleepMs: number; provider: string }
  | { type: "done"; jobId: number;
      stems: { name: string; pcm: ArrayBuffer }[];  // transferred back
      pcm: ArrayBuffer;                              // source returned
      stats: SeparationStats }
  | { type: "cancelled"; jobId: number; pcm: ArrayBuffer }
  | { type: "error"; jobId: number; message: string; pcm?: ArrayBuffer }
  | { type: "ready"; capabilities: Capabilities };
```

Rules:

- **jobId on every message.** The client ignores events for stale
  jobIds (cancel-then-restart races, respawned worker). This is the
  worker analogue of the bug-#5 re-entry guard; keep both.
- **Progress is per segment, throttled to ≥100 ms** between posts
  (segments are seconds long, so this is naturally satisfied; the
  throttle guards future smaller segments). Progress carries the
  per-segment DSP/inference/sleep split + actual provider — this is
  the instrumentation perf-3x-plan step 6 demands, and it feeds the
  resource-monitor proxies (duty %, provider, tensor MiB) honestly.
- **Errors are strings, not Error objects** (structured clone of
  Error is inconsistent across browsers). Client rethrows
  `new Error(message)` so `runSeparation`'s existing message-based
  handling ("cancelled", "Session already started") keeps working.
- **No functions/DOM/AbortSignal across the boundary.** AbortSignal
  stays client-side; abort → `{type:"cancel"}` message.

## Transferables and buffer ownership

Sizes that matter (4-min song, 44.1 kHz stereo float32):
source PCM = 240 s × 44100 × 2 ch × 4 B ≈ **84.7 MB**; each stem the
same; MDX model 63.7 MiB, Spleeter 2-stem 37.5 MiB. Copying these via
structured clone would add seconds and GC pressure — everything big
moves as a transferable `ArrayBuffer` (zero-copy, ownership moves).

Ownership contract (the subtle part):

1. **Source PCM: transfer, don't copy — and always return it.**
   `source.pcm` is needed on the main thread after separation
   (re-separate with another model, original playback). Copying
   84.7 MB to send (`pcm.slice()`) doubles peak memory. Instead the
   client transfers `source.pcm.buffer` itself, and the worker
   **must** transfer it back in `done` / `cancelled` / `error`.
   Client re-wraps: `source.pcm = new Float32Array(returned)`.
   - Precondition: `pcm` must be a whole-buffer view
     (`byteOffset === 0`, `byteLength === buffer.byteLength`) —
     assert, else fall back to a slice-copy. Decoded audio from
     `decodeAudioFile` satisfies this today; assert anyway.
   - During the job the main thread has no PCM: UI must not offer
     original-playback/export mid-separation (it doesn't today —
     controls are disabled while `separating`). Keep it that way, or
     snapshot a downmixed waveform preview before transfer.
   - Crash risk: if the worker dies hard (OOM kill, terminate), the
     source buffer is gone. Recovery = reload the song from the
     audio library (OPFS) — it is already persisted there. Client
     error path: "worker died, song reloaded from library" and
     re-`loadSong`. Acceptable; document it.
2. **Stems: transferred back** in `done`, one ArrayBuffer per stem.
   Worker must not touch them after posting.
3. **Model bytes: normally never transferred.** The worker reads
   OPFS directly — `navigator.storage.getDirectory()` is available
   in dedicated workers in Chrome/Android (Jon's target) and modern
   Firefox/Safari. So `ModelStore`'s OPFS read path is shared code;
   only the in-memory fallback `Map` is main-thread-only. When
   `store.persistent === false`, the client reads each file on the
   main thread and posts `modelBytes` as transferables (one-time
   37–64 MiB move; main thread loses its copy, so only do this when
   OPFS is absent — and then keep a client-side copy if re-runs are
   expected, or re-download. Simpler v1: slice-copy in that rare
   path and accept the memory).
4. **ORT tensors stay inside the worker.** No tensor ever crosses
   postMessage. The existing CPU→GPU→CPU tensor copies per segment
   (Spleeter 4 MiB, MDX 12 MiB each way) are unchanged by this move;
   IO-binding/`preferredOutputLocation` is a separate lever
   (perf-3x-plan step 6).

Peak-memory estimate (MDX, 4-min song, worker): source 84.7 +
2 stem outputs 169.4 + weight array 42.3 + segment/spectrogram
scratch (tens of MB) + model 63.7 + ORT session ≈ **est. 400–550 MB**
in the worker, vs the same total today split across main thread.
The worker doesn't reduce peak; it relocates it. If phone OOM shows
up, the follow-up is segment streaming (below), not a bigger heap.

### Later: SharedArrayBuffer / segment streaming (not v1)

- With cross-origin isolation (coi-serviceworker, below),
  `SharedArrayBuffer` would let main+worker share the PCM with zero
  transfer and no ownership dance — but Atomics-based flow control
  is real complexity; only if profiling shows transfer/ownership
  pain. Transfer is already zero-copy; SAB buys little here.
- Segment streaming (main sends segment N+1 while worker crunches N,
  worker streams stem chunks back) would cut peak memory ~3× and
  allow progressive stem playback. It requires reworking
  `SegmentedEngine` into a pull-based iterator. Defer until a
  memory problem is measured, not imagined.

## ORT inside the worker

- `ort.ts` moves as-is; `loadOrt()` dynamic-imports the pinned CDN
  module (`onnxruntime-web@1.20.1/dist/ort.webgpu.min.mjs`) from
  inside the worker. Module workers support dynamic `import()`;
  the service worker runtime-caches the CDN file (existing sw.js
  behavior covers worker fetches too, since the SW controls the
  scope). First-run-online caveat is unchanged from today.
- **WebGPU in a dedicated worker:** `navigator.gpu` is exposed in
  dedicated workers in Chrome (incl. Android). Capability detection
  must run **in the worker** and report back in the `ready` event —
  main-thread `navigator.gpu` existing does not prove the worker
  sees it. Settings/resource monitor should display the worker's
  reported provider, not the main thread's guess. (This also fixes
  the "WebGPU available ≠ WebGPU executed" honesty gap: report the
  provider the session actually created with.)
- **WASM EP in worker:** ORT spawns its own pthread workers
  (nested workers) when `env.wasm.numThreads > 1`; that needs
  SharedArrayBuffer → cross-origin isolation (below). Without COI,
  numThreads stays 1 — same as today, no regression.
  `ort.env.wasm.proxy` must stay **false** (we are already in a
  worker; proxy mode would add a second hop).
- Session lifecycle: create per job, `release()` in `dispose` —
  same as today (`runSeparation` finally-block). Keep the worker
  itself alive across jobs (ORT module + compiled WASM/shaders stay
  warm; respawning per song would repay CDN parse + shader compile).
  Respawn only on hard-cancel/crash.
- `runSerialized` queue stays in the worker (bug #5 protection is
  about ORT, not threads). With one job at a time it's mostly
  belt-and-braces for Spleeter's multi-session runs — keep it.
- Session options to add while we're here (perf-3x-plan step 6):
  `graphOptimizationLevel: "all"`; log actual EP + per-segment
  timings into progress events. IO binding: try behind a flag,
  measure, keep only if it wins on the phone.

## Progress, cancel, failure

- **Progress:** `SegmentedEngine.separate` already calls
  `onProgress(fraction)` per segment; worker forwards it with
  segment index/count + timing split. Client maps to the existing
  status line (%, elapsed, ETA already computed in `runSeparation`).
- **Soft cancel (normal path):** client posts `{type:"cancel"}`;
  worker sets a flag checked at the top of the segment loop (same
  place `signal.aborted` is checked today) → posts `cancelled`
  with the source buffer back. Latency = remainder of current
  segment (est. 1–10 s MDX phone, less Spleeter). UI copy should say
  "cancelling after this segment" — it already does.
  An in-flight `session.run()` or synchronous DSP burst cannot be
  interrupted; do not pretend otherwise.
- **Hard cancel (escape hatch):** if no `cancelled`/`done` within a
  grace period (suggest 15 s) after soft cancel, or on worker
  `error` event, client calls `worker.terminate()`, respawns a
  fresh worker, and recovers the song from the audio library
  (source buffer was lost with the worker). Surface this honestly
  in status/log; it should be rare.
- **Worker crash/OOM:** `worker.onerror` + a job watchdog (no
  progress for est. 60 s → treat as hung, hard-cancel path).
  Watchdog threshold must exceed worst legit segment time on Eco
  (sleep included) — compute from heaviness, or reset on any event.
- **Re-entry:** client rejects a second `separate()` while a job is
  active (existing `separating` guard in App stays too).

## Heaviness duty-cycle (in the worker)

Replace the current fixed yields in `SegmentedEngine` with a real
duty cycle, driven by `SeparateOptions.heaviness`:

| Tier | Overlap | Duty cycle | Sleep after segment | WASM threads cap |
|---|---|---|---|---|
| Eco | 0.25 s | ~50% | `segmentMs × 1.0` | 1–2 |
| Balanced | 0.5 s | ~80% | `segmentMs × 0.25` | up to 4 |
| Max | 1.0 s | 100% | none | up to 4 |

- `segmentMs` = measured DSP+inference time for that segment;
  sleep = `segmentMs × (1−duty)/duty`, via `setTimeout` in worker.
  (Current code: eco = half of 1 s overlap + fixed 30 ms — replace
  both numbers with the tier table; 30 ms against multi-second
  segments is a rounding error, not a duty cycle.)
- **Pause conditions:** main thread watches `visibilitychange` and
  `navigator.getBattery()` (workers can't see document visibility;
  battery API availability in workers is spotty) and posts
  `{type:"throttle", paused}`. Eco: pause while hidden or
  battery <20% unplugged. Balanced: pause only while hidden
  (optional; make it a setting later). Worker checks the flag
  between segments and waits (poll 500 ms) until unpaused or
  cancelled. Progress events report `paused` so UI can say why.
- Duty-cycle sleep is reported in progress (`sleepMs`) so the
  resource monitor's load proxy is measured, not theatrical.
- Thermal honesty: no thermal API exists; infer throttling from
  segment-time drift in the log (perf-3x-plan). Eco's sleep is the
  mitigation; say so in UI copy.

## coi-serviceworker (cross-origin isolation on GitHub Pages)

Goal: `crossOriginIsolated === true` → SharedArrayBuffer → ORT WASM
threads 1 → up to 4 (est. up to ~3× WASM-EP inference; irrelevant
when WebGPU EP runs, valuable as fallback/Eco-CPU mode) and
`performance.measureUserAgentSpecificMemory()` for the monitor.

Key constraint: **one service worker per scope.** We already ship
`public/sw.js`; do not add a second SW. Merge the coi trick into
the existing fetch handler: for same-origin responses, re-emit with
headers

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
```

- `credentialless` (not `require-corp`) so cross-origin subresources
  without CORP headers — the jsDelivr ORT module, YouTube thumbnails
  — keep loading. Companion `http://localhost:8787` fetches: COEP
  credentialless allows no-cors/credentialless cross-origin loads;
  our companion calls are CORS fetches to localhost — **must test**
  on Jon's phone (search/formats/download) with COI on; this is the
  highest-risk interaction in the whole plan.
- First visit: page loads non-isolated, SW installs, needs **one
  reload** to become isolated (standard coi-serviceworker dance:
  if `!crossOriginIsolated && SW controlling && !sessionStorage
  flag`, reload once). Guard against reload loops with the flag;
  never reload mid-separation or with unsaved state. Remember the
  bug-#5 stale-shell lesson: keep shell network-first, and the
  update banner logic in `src/main.ts` must keep working.
- Capability detection already keys off `crossOriginIsolated`, so
  threads light up automatically once isolated. Worker inherits
  isolation from the page (dedicated workers are COI if the owner
  is) — verify `crossOriginIsolated` inside worker and report in
  `ready`.
- Feature-flag it (setting, default on after phone verification;
  kill-switch if companion/PWA-install breaks). Firefox Android
  supports COOP/COEP + SAB; Safari historically lags — fallback is
  today's behavior, no hard dependency.
- PWA installability: COOP/COEP headers injected by SW don't affect
  manifest/install criteria. Verify install + standalone launch
  after enabling (bug #2 territory — regression-test it).

Sequencing: ship the worker first (no COI), verify on phone, then
COI as its own change. Bundling them makes failures unattributable.

## File-by-file implementation steps

1. **`src/engines/worker-protocol.ts`** (new): message/event types,
   `SeparationStats`, heaviness type re-export. No runtime code
   except maybe `isWorkerEvent` guard.
2. **`src/engines/engine.ts`**: extend `SeparateOptions` with
   `dutyCycle` + `shouldPause?: () => boolean` (worker supplies);
   replace fixed yields with tier table (overlap 0.25/0.5/1.0 s,
   sleep formula); `onProgress` gains optional stats param
   (segment, dspMs, inferMs, sleepMs) — keep fraction first arg so
   existing callers/tests don't break. Timing hooks: measure around
   `separateSegment`; inference-vs-DSP split needs engines to report
   — add optional `lastSegmentStats` on `SegmentedEngine` that
   spleeter/mdx fill (time around `runModel` calls).
3. **`src/engines/ort.ts`**: report actual provider from
   `createSession` (return `{session, provider}` or a module-level
   `lastProvider`); add `graphOptimizationLevel: "all"`; ensure
   `env.wasm.proxy = false`; numThreads from capabilities passed in
   (worker computes its own). No API break for main-thread fallback.
4. **`src/storage/modelStore.ts`**: extract OPFS read into a shared
   helper usable from worker (`readModelFileOpfs(modelId, name)`);
   `ModelStore.readFile` uses it + memory fallback. Worker builds a
   minimal store shim `{ readFile: readModelFileOpfs }` — engines
   only call `store.readFile`, so type it as `Pick<ModelStore,
   "readFile">` in `EngineFactory` to make the shim honest.
5. **`src/engines/separation.worker.ts`** (new): `onmessage`
   dispatch; on `separate`: build engine via `ENGINE_FACTORIES`
   with OPFS shim (or posted `modelBytes` shim), run with
   cancel-flag + pause-flag + duty cycle, post progress/done/
   cancelled/error with transfers; on load, post `ready` with
   worker-side capabilities. Wrap everything in try/catch → `error`
   event (never let the worker die silently with the source buffer).
6. **`src/engines/worker-client.ts`** (new): `WorkerSeparationEngine
   implements SeparationEngine` — lazy-spawn worker
   (`new Worker(new URL("./separation.worker.ts", import.meta.url),
   { type: "module" })`, Vite bundles it), job management,
   AbortSignal→cancel message, watchdog, hard-cancel/respawn,
   source-buffer return + re-wrap, visibility/battery throttle
   watcher. Plus `createSeparationEngine(model, store)` factory
   that picks worker vs in-process fallback
   (`typeof Worker === "undefined"` or spawn throws → today's path).
7. **`src/ui/app.ts`**: `runSeparation` uses the new factory;
   status line consumes progress stats (provider, duty %);
   source PCM re-wrap after job; worker-died recovery reloads song
   from audio library. Keep all existing guards/copy.
8. **`src/runtime/capabilities.ts`**: unchanged logic; add
   `detectCapabilities` use inside worker (already pure/navigator-
   like — pass worker `navigator` + `crossOriginIsolated`).
9. **`vite.config.ts`**: confirm worker bundling defaults
   (`worker.format: "es"` for module worker + code-splitting of
   engine imports); check built output under `/out-of-pitch/` base
   path — worker URL must resolve under GitHub Pages subpath.
10. **`public/sw.js`** (COI step, separate change): COOP/COEP
    header injection + cache version bump; **`src/main.ts`**:
    one-time reload-if-not-isolated dance with loop guard.
11. **Docs**: update `docs/PERFORMANCE.md` (worker numbers once
    measured), `docs/STATUS.md` feature rows 11/12/13.

## Risks

- **WebGPU in worker on Mali-G68/Chrome Android** — expected to
  work, must verify on Jon's phone; fallback is WASM in worker
  (still responsive UI, slower inference). Mitigation: `ready`
  event reports real provider; Settings shows it; no silent claim.
- **ORT CDN import inside worker + SW cache:** module worker +
  cross-origin dynamic import; verify offline second run works
  (SW runtime cache). If CDN-in-worker breaks, bundle ORT instead
  (bigger shell; last resort).
- **Source-buffer loss on worker death** — recovery via audio
  library reload (designed above); test it by force-terminating.
- **Memory peak relocation:** worker heap limits may differ from
  main thread; MDX est. 400–550 MB peak could OOM-kill the worker
  on lower-RAM devices (Jon has 12 GB; still, watch it). Mitigation
  path: segment streaming (deferred) or Eco=Spleeter default.
- **COI breaking companion/thumbnails/install** — highest-risk
  item; ship separately, feature-flagged, phone-verified
  (YouTube search→formats→download, PWA install, offline launch).
- **Cancel latency** = up to one segment; UI copy must not promise
  instant stop. Hard-cancel grace period tuned on device.
- **Vite/GitHub Pages base path** for worker chunk URL — classic
  silent 404; verify in deployed build, not just dev.
- **Safari/Firefox worker quirks** (module workers, OPFS in worker,
  WebGPU absence) — in-process fallback keeps them working at
  today's speed; don't gate features on worker success.
- **Progress/ETA regressions:** stats-rich progress must not break
  the existing status/ETA rendering or bug-#5 guards.

## Test plan

- **Unit** (`tests/worker-protocol.test.ts`): message guards;
  duty-cycle sleep formula per tier; overlap per tier → segment
  counts (MDX 49→~44→~42, Spleeter ~23) as pure functions.
- **Integration** (`tests/worker-client.test.ts`): fake Worker
  (scripted postMessage) — job lifecycle, progress forwarding,
  cancel → `cancelled` returns source buffer, stale jobId events
  ignored, error rethrow preserves message, watchdog hard-cancel +
  respawn, fallback when Worker constructor throws. Existing
  `tests/engines.test.ts` (mocked ORT) and `tests/ort.test.ts`
  (bug #5 queue) must pass unchanged — engine code is shared.
- **Regression:** bug #5 (no double-run, Cancel only while busy),
  bug #2 (manifest/install untouched by COI step), overflow/CSS
  guards unaffected. Add: source PCM byte-identical after
  done/cancel/error round-trip (ownership contract).
- **Perf** (`tests/perf.test.ts`): duty-cycle timing with fake
  timers where possible; segment-count budgets per tier. Real
  numbers come from device, not VM.
- **On-device (Jon, plugged in, cooled, one song):** Spleeter +
  MDX before/after — wall time, provider actually used, UI
  responsiveness during run (scroll/tap/tab-switch), Eco duty
  cycle feel + battery drain, cancel latency, companion YouTube
  flow with COI on, offline relaunch, PWA install still offered.
  Log per-segment DSP/infer/sleep via export-logs for the record.

## Estimated effect (labeled)

| Change | Wall-clock (est.) | Responsiveness | Confidence |
|---|---|---|---|
| Worker move alone | ~1× (0.95–1.05×) | UI free during generation | High |
| + duty-cycle tiers | Eco slower wall, ~half heat; Balanced ~1.1× vs Max | Phone usable in Eco | Medium |
| + residual iSTFT, overlap tiers | MDX DSP −25–35%, work −10–15% | — | Medium (perf-3x-plan) |
| + WASM FFT (separate lever) | MDX DSP RTF 0.306→<0.05 VM target | — | Medium |
| + coi-serviceworker | WASM-EP inference up to ~3×; WebGPU path ~1× | — | Medium |
| **Stacked (perf-3x-plan)** | **MDX 25–45→6–12 min; Spleeter 4–8→2–4 min / 4-min song** | **Responsive throughout** | **Estimate — verify on device** |

Effort estimate: worker + client + protocol + tests ≈ half a day
of focused work; COI merge + phone verification ≈ 1–2 h more,
mostly testing. The engine code being DOM-free already is what
makes this cheap — keep it that way (no DOM imports under
`src/engines/` or `src/audio/`, enforced by review; consider an
oxlint no-restricted-imports rule later).
