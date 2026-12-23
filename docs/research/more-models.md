# More runnable separation models — research (2026-12-23)

Beyond today's runnable set (Spleeter 2/4-stem fp16, UVR MDX-Net Voc_FT).
Sizes are exact bytes where a source stated them; otherwise labelled approx.
Phone = Jon's realme 11 Pro+ 5G, Dimensity 7050, Mali-G68, 12 GB, browser
ORT Web (WebGPU→WASM 1-thread on GitHub Pages). Times are estimates.

## Ranked adoption list

### 1. SCNet (int8 ONNX) — best new 4-stem, MIT weights ⭐
- File: `scnet.int8.onnx`, **12,900,277 B**, sha256
  `98228931494151762a1c4ab1ec7899a894b1f81fd4a509921a9d2f9bacc50845`
  (audiojs/scnet on HF; float32 export 42.8 MB, weights stored int8/fp16,
  computed fp32 — ORT folds Cast+scale at load).
- License: **MIT, weights explicitly confirmed by author** (starrytong/SCNet
  issue #35, 2026-07-17: redistribute incl. ONNX with attribution). Trained on
  MUSDB18-HQ (educational-use dataset; whether that reaches weights unsettled).
- Quality (MUSDB18 test previews, median SDR): vocals 9.88, drums 9.43,
  bass 8.35, other 6.15 dB — far above Spleeter 4-stem (~5.7 avg), close to
  HTDemucs, **without HTDemucs' license block**.
- Graph: network-only, `mix_spec [1,4,2049,476]` → `stems_spec [1,16,2049,476]`,
  STFT n_fft 4096 hop 1024 no window, 11 s segments every 2.75 s (75% overlap
  in reference demix — reducible for speed at small SDR cost).
- Browser proof: audio.js.org stem-splitter runs it via ORT Web today.
  RTF (their measures): Node CPU 0.70, browser WASM 1.7, WebGPU 0.91
  (desktop-class). Memory ~1.4–2 GB for a 4-min song in Chromium.
- Phone feasibility: **plausible but heavy** — est. RTF 2–5 on Mali-G68
  WebGPU / WASM, i.e. ~8–20 min per 4-min song, RAM the risk. Eco tier:
  larger segment step (less overlap) + worker. Needs new engine (STFT 4096
  pow2 = cheap, no Bluestein; 4-stem output handling).
- SCNet-large sibling: `scnet-large.int8.onnx` **45,082,486 B**, sha256
  `b2dc586a1e0e6c0afe4915e9057ea29111397b7bbf589edc3d85de91de79cd72`, MIT,
  SDR vocals 11.00/drums 10.27/bass 8.21/other 6.87, RTF ~3× SCNet —
  desktop/companion tier, phone only as "max" experiment.

### 2. UVR MDX-Net Inst_HQ_3 + Kim_Vocal_2 — drop-in MDX variants ⭐
Same architecture family as Voc_FT already running; engine needs
parameterisation (n_fft/dim_f/compensate/primary-stem), not a rewrite.
Current `src/engines/mdx.ts` hardcodes Voc_FT (7680/3072/1.021, vocals out).
- **Inst_HQ_3**: predicts instrumental (vocals = residual), n_fft 6144,
  dim_f 3072, compensate 1.022, full-band to 22.05 kHz (Voc_FT caps ~17.6).
  audio-separator's default model; best karaoke/instrumental quality in zoo.
  66.8 MB class (same size as Voc_FT's 66,762,490 B; exact bytes UNVERIFIED).
  fp16 repacks exist (~33.4 MB, kamvox/bvx-studio) — halved download.
- **Kim_Vocal_2** (KimberleyJSN): predicts vocals, n_fft 7680, dim_f 3072,
  compensate 1.009. Cleanest a-cappella in zoo per UVR guides. 66.8 MB class.
- License: UVR-team models MIT-with-credit per UVR README; Kim_Vocal_2 is
  third-party — **no stated license** (per Sabitori_UVR registry). Same
  download-on-demand posture as Voc_FT; credit UVR/Kim.
- Phone: same cost class as Voc_FT (est. 8–20 min/4-min song native,
  25–45 browser WASM until worker/WASM-FFT lands). Inst_HQ_3's n_fft 6144
  still Bluestein in JS.
- Also in zoo, same engine: Inst_Main (52.8 MB, n_fft 5120/dim_f 2048),
  Inst_HQ_4 (59.1 MB, 5120/2560), Kim_Inst, Crowd_HQ_1 (59.1 MB, crowd noise),
  Reverb_HQ_By_FoxJoy (66.8 MB, de-reverb — nice pre-process for pitch).

### 3. UVR_MDXNET_KARA_2 — lead/backing vocal split ⭐
- `UVR_MDXNET_KARA_2.onnx` **52,832,612 B** (musetric repack, sha256
  `f90e997ad60af6bf25bac77ad02f5e127a564d363a2b60ecb41100cd83e4ba12`),
  n_fft 5120, dim_f 2048, compensate 1.065, predicts backing (lead = residual).
  Runs on an isolated vocal stem: lead vs harmony/backing — pairs with
  Voc_FT/Kim_Vocal_2 for per-voice pitch. Browser-proven (musetric, WebGPU).
- License: UVR zoo, no per-file license stated; download-on-demand + credit.
- Phone: smaller dim_f than Voc_FT → somewhat cheaper; same MDX engine.

### 4. KUIELab MDX-Net a/b set — cheap per-stem models
- kuielab_a_{vocals,drums,bass,other}.onnx, ~29.7 MB each (28.3 MiB),
  b_drums 21.9 MB. One stem per model (residual = rest). MDX Challenge 2021
  winners' architecture; per-stem n_fft varies (drums 4096, bass 16384,
  other 8192, dim_f 2048, dim_t 512).
- License: code MIT, **weights no stated license**.
- Phone: 4 models = ~119 MB total, 4 passes — worse than SCNet on every axis
  except per-stem selectivity (e.g. bass-only extraction). Low priority.

### 5. Open-Unmix UMX-HQ — MIT, browser-proven, dated quality
- 4 networks (vocals/drums/bass/other), fp32 35.6 MB each (~142 MB total),
  fp16 17.8 MB each (~71 MB). Vocals fp16 export verified:
  17,820,856 B, sha256 `3d05709f…b6ccb` (edgetools/umx-hq).
  Other-stem fp32: 35,623,507 B (MixDirective).
- License: **MIT weights** (Zenodo 3370489). Avoid umxl (CC BY-NC-SA).
- Quality: vocals SDR ~6.75 — below SCNet/MDX. RTF browser WASM 0.12
  (desktop) — fast; but JS-side Wiener EM dominates, memory ~1.3 GB Node.
- Verdict: only if a fast MIT 4-stem fallback is wanted; SCNet beats it.

### 6. Mel-Band RoFormer Kim (already catalogued) — quality ceiling, desktop
- 464,050,097 B fp16 ONNX, MIT, vocals SDR 12.08 (best here). RTF WebGPU
  0.56 on M4 Max-class; phone: not feasible (size + attention + shader-f16
  requirement on some GPUs). Companion/desktop only. Karaoke variant exists
  (~460 MB, lead/backing).

### 7. BS-RoFormer variants — license-blocked / heavy
- anvuew vocals: GPL-3.0 weights, browser ONNX via unblend (fp16 ~half of
  fp32; exact bytes in unblend registry, UNVERIFIED here). GPL decision needed.
- anvuew karaoke (lead/backing): ONNX ~210 MB fp32, GPL-3.0,
  sha256 `7bbf6a27…18a5` (stemlight-models); another export 213,031,196 B.
- SW 6-stem (jarredou): fp16 ONNX 336 MB, **weights unlicensed** despite
  "MIT" labels on exports — do not bundle; personal/companion only.
- viperx ep317: already catalogued, unlicensed, 639,331,213 B ckpt;
  uint8 ONNX ~158 MB exists (xycld) — still unlicensed weights.

### 8. HTDemucs ONNX (already catalogued) — license-blocked
- 4s fp16 gz 141,601,329 B / 6s 114,203,693 B (aruiki); WASM heap ~3.25 GB,
  WebGPU-only in practice, weights scientific-use-only. SCNet removes the
  reason to touch this on phone.

### 9. MDX23C InstVoc HQ — companion only
- `MDX23C-8KFFT-InstVoc_HQ.ckpt` **448,101,203 B**, sha256
  `49d51472…816`, TFC-TDF v3, n_fft 8192. No browser ONNX export found
  (CoreML int8 ~107 MB exists for iOS). PyTorch/companion tier.

### 10. Conv-TasNet — skip
- Music adaptation exists (Demucs v2 repo, SDR 5.7, artifacts in MOS),
  no maintained pretrained ONNX for music stems, waveform-domain = huge
  activations at 44.1 kHz. No adoption case vs SCNet/MDX.

## Adoption order
1. **Parameterise MDX engine** → Inst_HQ_3, Kim_Vocal_2, KARA_2, Inst_Main
   (days→hours; reuses Voc_FT path, fp16 repacks halve downloads).
2. **SCNet engine** (new STFT-4096 pipeline; MIT; best legal 4-stem;
   segment-step knob = heaviness lever).
3. SCNet-large + Mel-Band Kim as desktop/companion "max" tier.
4. UMX-HQ only as fast MIT fallback; KUIELab only for single-stem extraction.
5. BS-RoFormer anvuew only after a GPL decision; SW/viperx/HTDemucs never bundled.

## Ready CSV rows (public/models.csv format; engine blank = not wired yet)
Exact bytes/sha only where verified above; blank = unverified, fill on download.

```csv
scnet-int8,SCNet 4-stem (int8 ONNX),separation,browser,MIT,,44100,drums|bass|other|vocals,https://huggingface.co/audiojs/scnet,"Band-split conv + dual-path LSTM; vocals SDR 9.88. Best legal 4-stem; engine not wired yet.",scnet.int8.onnx|https://huggingface.co/audiojs/scnet/resolve/main/scnet.int8.onnx|12900277|98228931494151762a1c4ab1ec7899a894b1f81fd4a509921a9d2f9bacc50845,"Weights MIT confirmed by author (starrytong/SCNet#35); trained MUSDB18-HQ. RAM ~1.4-2 GB/4-min song desktop-measured.",,
scnet-large-int8,SCNet-large 4-stem (int8 ONNX),separation,browser,MIT,,44100,drums|bass|other|vocals,https://huggingface.co/audiojs/scnet-large,"Vocals SDR 11.00; ~3x SCNet cost. Desktop/companion tier; engine not wired yet.",scnet-large.int8.onnx|https://huggingface.co/audiojs/scnet-large/resolve/main/scnet-large.int8.onnx|45082486|b2dc586a1e0e6c0afe4915e9057ea29111397b7bbf589edc3d85de91de79cd72,Weights MIT confirmed by author; trained MUSDB18-HQ.,,
uvr-mdx-net-inst-hq-3,UVR MDX-Net Inst HQ 3,separation,browser,MIT-with-credit (UVR statement; hosting repo has no LICENSE file),,44100,accompaniment|vocals,https://github.com/Anjok07/ultimatevocalremovergui,"Instrumental-first MDX (n_fft 6144, full-band 22.05 kHz); audio-separator default. Needs parameterised MDX engine.",UVR-MDX-NET-Inst_HQ_3.onnx|https://huggingface.co/nomadkaraoke/public_uvr_models/resolve/main/UVR-MDX-NET-Inst_HQ_3.onnx||,Download-on-demand only; credit UVR. Exact bytes/sha256 unverified (~66.8 MB).,66800000,~66.8 MB (HF listing; exact bytes unverified)
kim-vocal-2,Kim Vocal 2 (MDX-Net),separation,browser,No stated license (third-party UVR zoo),,44100,vocals|accompaniment,https://github.com/Anjok07/ultimatevocalremovergui,"Cleanest a-cappella in UVR zoo (n_fft 7680). Needs parameterised MDX engine.",Kim_Vocal_2.onnx|https://huggingface.co/nomadkaraoke/public_uvr_models/resolve/main/Kim_Vocal_2.onnx||,Download-on-demand only; credit KimberleyJSN/UVR. Exact bytes/sha256 unverified (~66.8 MB).,66800000,~66.8 MB (HF listing; exact bytes unverified)
uvr-mdxnet-kara-2,UVR MDX-Net Karaoke 2 (lead/backing),separation,browser,No stated license (UVR zoo),,44100,lead-vocals|backing-vocals,https://github.com/Anjok07/ultimatevocalremovergui,"Splits isolated vocal stem into lead vs backing/harmony (n_fft 5120). Needs parameterised MDX engine.",UVR_MDXNET_KARA_2.onnx|https://huggingface.co/nomadkaraoke/public_uvr_models/resolve/main/UVR_MDXNET_KARA_2.onnx|52832612|,Download-on-demand only; credit UVR. Size from musetric repack of same graph; sha256 of this URL unverified.,,
open-unmix-umxhq,Open-Unmix UMX-HQ 4-stem,separation,browser,MIT,,44100,vocals|drums|bass|other,https://github.com/sigsep/open-unmix-pytorch,"Bi-LSTM magnitude masking + Wiener EM; vocals SDR ~6.75. Fast MIT fallback; engine not wired yet.",,Avoid umxl weights (CC BY-NC-SA). fp16 ~17.8 MB x4; fp32 35.6 MB x4.,71200000,fp16 total ~71 MB (4 x ~17.8 MB; exact per-file bytes unverified)
bs-roformer-anvuew,BS-RoFormer anvuew vocals,separation,browser,GPL-3.0 weights,,44100,vocals|accompaniment,https://huggingface.co/Ryan5453/unblend,"Browser ONNX via unblend (fp16/fp32). GPL decision required before bundling.",,Exact ONNX bytes/sha256 in unblend registry; unverified here.,,
mdx23c-instvoc-hq,MDX23C InstVoc HQ,separation,companion,No stated license (UVR zoo),,44100,vocals|accompaniment,https://github.com/Anjok07/ultimatevocalremovergui,"TFC-TDF v3 checkpoint; no browser ONNX export. Companion/PyTorch only.",MDX23C-8KFFT-InstVoc_HQ.ckpt|https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/MDX23C-8KFFT-InstVoc_HQ.ckpt|448101203|49d51472769e34a2501cd1da782346a3212555c3a5619fc2c53507445528d816,,,
```

## Sources
- audiojs/scnet + scnet-large HF cards (exact bytes/sha, MIT confirmation,
  graph contract, SDR): https://huggingface.co/audiojs/scnet ·
  https://huggingface.co/audiojs/scnet-large
- @audio/neural-separate (RTF/memory table, UMX-HQ/Mel-Band/SCNet):
  https://audio.js.org/package/neural-separate/
- UVR zoo listings (sizes): https://huggingface.co/nomadkaraoke/public_uvr_models/tree/main ·
  https://huggingface.co/FuouM/Sabitori_UVR (per-file license registry)
- MDX params (kamvox): https://huggingface.co/uddompang/kamvox-voice-separator
- KARA_2 contract/size: https://huggingface.co/musetric/uvr-mdxnet-kara2-onnx
- UMX-HQ exports: https://huggingface.co/edgetools/umx-hq ·
  https://huggingface.co/MixDirective/open-unmix-umxhq-other-onnx
- BS-RoFormer browser/GPL: https://huggingface.co/Ryan5453/unblend ·
  https://huggingface.co/HiggityPiggity/stemlight-models
- MDX23C ckpt: https://huggingface.co/Politrees/UVR_resources/blob/491e44cfaf909b73ce14f6185298de9c82867de3/MDX23C_models/MDX23C-8KFFT-InstVoc_HQ.ckpt
- Conv-TasNet music: https://github.com/facebookresearch/demucs/tree/v2
