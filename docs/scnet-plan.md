# SCNet engine plan (Option A, chosen by Jon 2026-12-23)

Goal: SCNet 4-stem separation runnable in the PWA on Jon's phone
(realme 11 Pro+, Dimensity 7050, Mali-G68) and computer, reusing the
existing engine architecture. SCNet-large rides the same engine as the
desktop/companion "max" tier.

## Model (verified in docs/research/more-models.md, re-verify on download)
- `scnet.int8.onnx` 12,900,277 B, sha256
  `98228931494151762a1c4ab1ec7899a894b1f81fd4a509921a9d2f9bacc50845`
  (huggingface.co/audiojs/scnet). MIT weights confirmed by author
  (starrytong/SCNet#35). Already catalogued in public/models.csv with
  exact size/sha; OPFS download + sha256 check already generic.
- `scnet-large.int8.onnx` 45,082,486 B, sha256
  `b2dc586a1e0e6c0afe4915e9057ea29111397b7bbf589edc3d85de91de79cd72`.
- Graph: `mix_spec [1,4,2049,476]` -> `stems_spec [1,16,2049,476]`,
  STFT n_fft 4096 / hop 1024 @44.1 kHz, ~11 s segments. Exact window,
  padding, channel/stem ordering: confirm against reference demix
  (@audio/neural-separate) before wiring — do not guess.

## Implementation slices
1. `src/engines/scnet.ts`: SegmentedEngine subclass like mdx.ts —
   STFT 4096 (pow2, cheap radix-2), pack [1,4,2049,476], one ORT run
   (WebGPU->WASM via ort.ts), unpack 4 stems, iSTFT each.
2. Heaviness -> segment step: eco = larger step (less overlap) + yield,
   balanced = reference step, max = full 75% overlap. SegmentedEngine
   overlap is currently fixed 1 s; extend with overridable overlap/step
   per heaviness without changing Spleeter/MDX behaviour.
3. Registry: `scnet` factory; catalog rows get `engine=scnet`
   (both scnet-int8 and scnet-large-int8), description drops
   "engine not wired yet".
4. Status phases unchanged (v0.6.3 accurate first-run/cached text is
   generic). Progress = segment fraction via SegmentedEngine.
5. Memory: outputs are 4 full-length stems + weight map (existing
   SegmentedEngine behaviour); segment tensors ~4*2049*476*4 B = 15.6 MB
   in, 62 MB out per segment — free per segment, no full-song spectrogram.

## Tests (testing_vitest_e2e_perf)
- Unit: pack/unpack ordering, segment step per heaviness.
- Integration (mocked ORT): 4 stems, names/order, length, reconstruction
  when mock returns mix/4 per stem; wrong output size throws.
- Regression: catalog scnet rows runnable + exact size/sha pinned;
  registry has scnet.
- Perf: SCNet segment DSP (STFT+iSTFT x4 stems, no model) budget +
  table row; phone/computer estimates in docs/PERFORMANCE.md labelled
  estimates (desktop RTF refs: WASM 1.7, WebGPU 0.91; phone est. RTF
  2-5 -> 162 s song ~5.5-13.5 min balanced, eco less).

## Ship
Version bump in package.json only (single source), docs/STATUS.md +
PERFORMANCE.md update, full tests + build, commit, push via PAT route,
verify Pages deploy + CI. Jon tests on phone: download 12.3 MiB model,
separate the 162 s song eco first, check stems + time + RAM survival.
