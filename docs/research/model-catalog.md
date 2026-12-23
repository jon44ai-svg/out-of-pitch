# Audio model catalog research

Researched 2026-12-23 from primary sources (official repos / Hugging Face model
cards / author statements) where possible. Anything not confirmed from such a
source is marked **UNVERIFIED**. Sizes are exact bytes where a source states
them, otherwise the rounded MB/GB shown by the hosting page.

Runtime classes:

- **browser-feasible** — a real ONNX/WASM artifact exists that ONNX Runtime Web
  (WebGPU and/or WASM) can run today, at a download/memory size a PWA can
  plausibly ship. "Feasible" does not mean fast on a phone.
- **companion-server-only** — realistic only on Jon's PC/companion process
  (PyTorch, multi-GB, training, or no usable browser export).
- **catalog-only** — list it, link out, do not offer download/run in the PWA
  (gated access, no pretrained voice, or license blocks redistribution).

License rule used throughout: **code license ≠ weights license.** Several
famous "MIT" audio models are MIT code with unlicensed or restricted weights.

## Summary table

| Model | Task | Representative downloadable file(s) | Size | Weights license | ONNX for browser? | Sample rate | Outputs | Runtime class |
|---|---|---|---|---|---|---|---|---|
| BS-RoFormer (viperx ep_317) | separation | `model_bs_roformer_ep_317_sdr_12.9755.ckpt` + yaml config | 639,331,213 B | **none stated (UNVERIFIED grant)** | community only (unblend SW/anvuew variants; xycld export ~615 MB fp32 / ~158 MB uint8, UNVERIFIED quality) | 44.1 kHz stereo | vocals / instrumental | companion-server-only (viperx ckpt); browser-feasible via anvuew GPL variant |
| BS-RoFormer (anvuew ft1) | separation | `bs_roformer_ft1_anvuew_sdr_12.55.ckpt` + `config.yaml` | ~204 MB (HF listing) | GPL-3.0 (model card) | yes, community (unblend browser ONNX fp16/fp32; exact ONNX bytes UNVERIFIED) | 44.1 kHz stereo | vocals / other | browser-feasible (WebGPU; GPL) |
| Mel-Band RoFormer (Kimberley Jensen) | separation | `MelBandRoformer.ckpt`; ONNX: `mel-roformer.fp16.onnx` | ckpt ~913 MB; ONNX fp16 464,050,097 B | MIT (HF card tag, relicensed from GPL-3.0 in 2026) | yes, community (audiojs, GPU-oriented; unblend) | 44.1 kHz stereo | vocals / instrumental (residual) | browser-feasible (WebGPU; 464 MB download) |
| HTDemucs / htdemucs_6s | separation | Meta `.th` checkpoints; community ONNX `.gzbin` | `.th` ~80.2 MB (htdemucs); ONNX fp16 gz 141,601,329 B (4s) / 114,203,693 B (6s) | **unlicensed / scientific-only per author statement — NOT MIT** | yes, community (aruiki WebGPU graphs; unblend; StemSplitio) | 44.1 kHz stereo | 4 stems; 6s adds guitar+piano | browser-feasible technically, license red flag |
| htdemucs_ft | separation | 4 specialist `.th` checkpoints (bag) | ~4× the single model; ONNX bag 660 MB fp16-weights (StemSplitio claim) | same as above | specialists yes; full bag no single browser graph (unblend: Python-only) | 44.1 kHz stereo | drums/bass/other/vocals | companion-server-only |
| MDX-Net UVR Voc_FT | separation | `UVR-MDX-NET-Voc_FT.onnx` | 66,762,490 B | MIT with credit to UVR per UVR README statement (hosting repo has no LICENSE file) | yes — native ONNX | 44.1 kHz stereo | vocals / instrumental (residual) | **browser-feasible (best size/quality default)** |
| Meta SAM Audio | prompt-guided isolation | gated HF repos `facebook/sam-audio-{small,base,large}` (+ `-tv`) | large-tv BF16 ~6.92 GiB, base-tv ~3.60 GiB (community mirror); official exact bytes UNVERIFIED (gated) | SAM License (custom, gated) | community ONNX for small exists but multi-GB, multi-file (DiT ~2 GB + PEAFrame ~5.8 GB + encoders) | 48 kHz | prompted target sound / residual | catalog-only (gated); companion-server if access granted |
| Spleeter 2-stem fp16 | separation | `vocals.fp16.onnx` + `accompaniment.fp16.onnx` | 19,681,017 + 19,681,024 B | MIT (Deezer; sherpa-onnx export) | yes | 44.1 kHz stereo | vocals / accompaniment | **browser-feasible (lightest)** |
| Spleeter 4-stem | separation | `{vocals,drums,bass,other}.fp16.onnx` (Best-Practice) | 19.7 MB each (~79 MB total, HF listing) | MIT weights; export Apache-2.0 | yes, community | 44.1 kHz stereo | vocals/drums/bass/other | browser-feasible |
| Spleeter 5-stem | separation | official TF `5stems.tar.gz` | 182.8 MB (SourceForge mirror listing) | MIT | no verified ONNX export found — UNVERIFIED | 44.1 kHz stereo | + piano | companion-server-only |
| RVC | voice conversion | base: `pretrained_v2/f0G40k.pth` (~73.1 MB) + `hubert_base.pt` (~190 MB) + `rmvpe.onnx` (361,688,443 B) + per-voice `.pth`/`.index` (user/community) | ~620 MB base stack before any voice | MIT code + MIT-tagged weights repo, **with authors' research-use-only condition**; per-voice models vary | partial: RMVPE ONNX official-ish; net_g ONNX export supported; ContentVec ONNX community | features 16 kHz; output 40 kHz (or 48 kHz tier) | converted voice (mono) | companion-server-only (browser pieces exist, no complete verified PWA pipeline) |
| Seed-VC | zero-shot voice/singing conversion | `DiT_..._f0_44k_..._ft_ema_v2.pth` 820,865,494 B (singing tier) + Whisper-small + BigVGAN + CAMPPlus + RMVPE | ~1.5–2.5 GB total stack (tier-dependent) | GPL-3.0 (code and weights repo) | no verified ONNX export — UNVERIFIED | 22.05 kHz VC tiers; 44.1 kHz singing tier | converted voice from 1–30 s reference | companion-server-only |
| So-VITS-SVC | singing voice conversion | no official pretrained voice; framework + ContentVec `checkpoint_best_legacy_500.pt` + user-trained `G_*.pth` | UNVERIFIED (depends on trained model) | code BSD-3-Clause (4.0) / AGPL-3.0 claimed for 4.1-Stable (conflicting, UNVERIFIED); **academic-use-only terms in README** | export script exists (`onnx_export.py`); no official ONNX weights | 44.1 kHz mono | converted singing voice | catalog-only (train-your-own; archived upstream) |
| Rubber Band (DSP) | pitch shift / time stretch | npm `rubberband-wasm` (community WASM builds) | package ~358 kB (@slangeder listing); `.wasm` ~336–365 kB in community builds | **GPL-2.0-or-later, or paid commercial license** | n/a — WASM + AudioWorklet builds exist | any (host rate) | pitch/time-shifted audio | **browser-feasible (license decision required)** |
| Stable Audio Open 1.0 | text-to-audio generation | gated HF `stabilityai/stable-audio-open-1.0`: `model.safetensors` 4.85 GB + T5 text encoder etc. | 4.85 GB main file (HF listing); repo ~9.76–15.7 GB with variants | Stability AI Community License (gated; commercial conditions) | no verified browser ONNX pipeline — UNVERIFIED | 44.1 kHz stereo out, ≤47 s | generated audio | catalog-only (gated); companion-server if terms accepted |
| AudioLDM (s-full-v2) | text/audio-to-audio generation | HF `cvssp/audioldm-s-full-v2` diffusers components (UNet safetensors 740,228,912 B; text encoder 501,241,456 B; + VAE/vocoder) | repo 3.37 GB (HF listing) | CC-BY-NC-SA-4.0 (model card) — **non-commercial** | no verified browser ONNX pipeline — UNVERIFIED | 16 kHz mono out | generated audio | companion-server-only |

## Per-model notes

### BS-RoFormer
Architecture code (lucidrains) is MIT; that says nothing about checkpoint
weights. The famous top-SDR checkpoint is viperx's
`model_bs_roformer_ep_317_sdr_12.9755.ckpt` (639,331,213 bytes, SHA-256
`5b84f37e…`, distributed via the UVR model repo release
`all_public_uvr_models`) — **no license has ever been stated for it**; treat as
personal-use-only, do not redistribute or bundle. A cleaner-license alternative
is anvuew's `bs_roformer_ft1_anvuew_sdr_12.55.ckpt` (~204 MB, GPL-3.0 on the HF
card), which unblend exports to browser ONNX (fp16 compute needs WebGPU
`shader-f16`, else fp32/WASM fallback). ZFTurbo's MSST framework (MIT) is the
training/inference code for both. 44.1 kHz stereo, vocals/instrumental.
Sources: https://github.com/lucidrains/BS-RoFormer ·
https://huggingface.co/anvuew/BS-RoFormer/tree/main ·
https://huggingface.co/Ryan5453/unblend ·
https://github.com/ZFTurbo/Music-Source-Separation-Training

### Mel-Band RoFormer
Kimberley Jensen's vocals checkpoint `MelBandRoformer.ckpt` (~913 MB) on HF
`KimberleyJSN/melbandroformer`, MIT per the model-card tag (originally GPL-3.0,
relicensed to MIT by the author in 2026; training-data rights not documented —
MUSDB18/MoisesDB are non-commercial datasets, a residual risk for commercial
use). Community ONNX: audiojs `mel-roformer.fp16.onnx`, 464,050,097 bytes,
fp16 weights/fp32 compute, graph takes an 8 s 44.1 kHz stereo segment's complex
spectrogram (STFT/iSTFT host-side), measured ~3.0 s/segment on M4 Max WebGPU —
desktop-class, not phone-class. unblend also ships browser ONNX variants.
Sources: https://huggingface.co/audiojs/mel-roformer ·
https://huggingface.co/Ryan5453/unblend

### HTDemucs (htdemucs_ft, htdemucs_6s)
Code MIT (facebookresearch/demucs, archived; adefossez/demucs maintained fork).
**Weights are not MIT**: the author's statement is that model weights are not
covered by the MIT license and are provided only for scientific purposes; other
catalogs simply call them unlicensed (distributed from Meta's CDN with no
terms). Official checkpoints: `955717e8-8726e21a.th` (htdemucs, ~80.2 MB),
htdemucs_ft = bag of 4 (`f7e0c4bc…`, `d12395a8…`, `92cfc3b6…`, `04573f0d…`),
`5c90dfd2-34c22ccb.th` (6s) under
`https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/`. Exact byte sizes
for ft/6s `.th` files: UNVERIFIED. Browser ONNX exists and works: aruiki's
WebGPU graphs (`htdemucs_4s.opt.fp16.istft.onnx.gzbin` 141,601,329 B transfer /
172,746,888 B inflated; `htdemucs_6s…` 114,203,693 / 142,573,723 B; a
vocals/instrumental ft-specialist graph also exists — note that is one
specialist, not the 4-model bag). WASM heap for the optimized graph measured
~3.25 GB — WebGPU-only in practice. 44.1 kHz stereo; 7.8 s segments.
Sources: https://huggingface.co/aruiki/stemstudio-htdemucs-onnx ·
https://huggingface.co/Ryan5453/unblend · https://stemsplit.github.io/demucs-onnx/models/

### MDX-Net (UVR)
Confirmed from Jon's Grayjay fork: `UVR-MDX-NET-Voc_FT.onnx`, 66,762,490 bytes,
SHA-256 `534b2070…`, native ONNX (n_fft 7680, hop 1024, dim_f 3072, dim_t 256,
compensate 1.021), 44.1 kHz stereo, vocals + residual instrumental. License
picture is better than the fork's "unclear" label but still statement-based:
UVR's README says third-party developers may use UVR-team models honoring MIT
with credit to UVR and its developers (Anjok07, aufr33); the hosting repo
(TRvlvr/model_repo) itself has no LICENSE file, and third-party models in the
same zoo (e.g. Kim_Vocal_2) have their own/no terms — check per file. This is
the best default browser separation model: one 64 MiB file, proven in-browser
by existing sites, and already proven on Jon's phone.
Sources: https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Voc_FT.onnx ·
https://huggingface.co/aaatmy/uvr-mdx-net-onnx

### Meta SAM Audio
Prompt-guided (text/visual/temporal) isolation of arbitrary sounds, 48 kHz.
Official weights are **gated** on HF (`facebook/sam-audio-small/base/large` and
`-tv` variants) under Meta's custom SAM License; access is per-repo approval.
Community BF16 mirrors put large-tv at ~6.92 GiB and base-tv at ~3.60 GiB;
official exact bytes UNVERIFIED (gated). A community ONNX export of the small
model exists but is a multi-file stack (DiT ~2 GB, PEAFrame ~5.8 GB, T5 ~440 MB,
vision ~1.2 GB, DACVAE ~430 MB, CLAP ~600 MB) — not browser-realistic, and one
export's card misstates the license as CC-BY-NC; trust the official SAM
License. Catalog-only for the PWA; companion-server only if Jon gets access.
Sources: https://raw.githubusercontent.com/facebookresearch/sam-audio/HEAD/README.md ·
https://huggingface.co/facebook/sam-audio-base/blob/main/README.md ·
https://huggingface.co/matbee/sam-audio-small-onnx

### Spleeter 2/4/5-stem
Deezer, MIT code and pretrained models, 44.1 kHz stereo. 2-stem fp16 ONNX
confirmed from the Grayjay fork (vocals 19,681,017 B + accompaniment
19,681,024 B, sherpa-onnx export, HF `csukuangfj/sherpa-onnx-spleeter-2stems-fp16`).
4-stem community ONNX (Best-Practice): four fp16 files at 19.7 MB each
(vocals/drums/bass/other), weights checked against Deezer's checkpoint.
5-stem (+piano) exists only as the official TensorFlow tarball
(`5stems.tar.gz`, 182.8 MB per mirror listing); no verified ONNX export found.
Quality ceiling is the known one: magnitude masking, modeled only to ~11 kHz.
Sources: https://github.com/deezer/spleeter ·
https://huggingface.co/Best-Practice/spleeter-4stems-onnx

### RVC
Framework, not a single model: a per-voice checkpoint (`.pth` + FAISS `.index`,
community/user-trained, licenses vary per voice) plus a base stack —
ContentVec/HuBERT features at 16 kHz (`hubert_base.pt` ~190 MB), RMVPE pitch
(`rmvpe.pt` 181,184,272 B / `rmvpe.onnx` 361,688,443 B), pretrained generator
base (`pretrained_v2/f0G40k.pth` ~73.1 MB; 48 kHz tier ~75.5 MB) from HF
`lj1995/VoiceConversionWebUI`. Output 40 kHz (or 48 kHz), mono, pitch shift in
semitones is a first-class parameter. Code MIT; weights repo MIT-tagged **but**
the authors add a research-use-only condition and full user responsibility for
voices produced. ONNX: RMVPE ships as ONNX, net_g export is officially
supported, ContentVec ONNX is community — pieces exist, but no complete
verified browser pipeline (retrieval index + chunking) was found. Companion
server; catalog entries should be per-voice with their own license field.
Sources: https://huggingface.co/lj1995/VoiceConversionWebUI/tree/main

### Seed-VC
Zero-shot conversion from a 1–30 s reference, no per-speaker training. Tiers:
tiny VC 22.05 kHz (DiT 142 MB + XLSR encoder ~1.2 GB + HIFT 81.9 MB), offline
VC 22.05 kHz (DiT 440 MB + Whisper-small + BigVGAN), singing SVC 44.1 kHz
(DiT `…f0_44k…ft_ema_v2.pth` 820,865,494 B + Whisper-small + BigVGAN 44k +
CAMPPlus + RMVPE), plus a v2 accent-conversion pair. Total stack ~1.5–2.5 GB
per tier. GPL-3.0 code and weights (HF `Plachta/Seed-VC`); upstream repo
archived. No verified ONNX export. Companion-server-only; GPL matters if the
companion is ever distributed.
Sources: https://github.com/Plachtaa/seed-vc/blob/main/README.md

### So-VITS-SVC
Singing conversion framework (SoftVC/ContentVec → VITS), 44.1 kHz mono,
pitch/formant control. **No official pretrained voice ships** — users train
their own (`G_*.pth`); base files are ContentVec
`checkpoint_best_legacy_500.pt` and optional NSF-HiFiGAN. Upstream
(svc-develop-team) is archived/discontinued; README terms say academic exchange
only, not production, dataset authorization is the user's problem. Code license
is reported BSD-3-Clause for 4.0 branches and AGPL-3.0 for 4.1-Stable —
conflicting, UNVERIFIED; either way the academic-use terms dominate. ONNX
export script exists for trained models. Catalog-only.
Sources: https://github.com/w-okada/so-vits-svc/blob/HEAD/README.md

### Rubber Band (DSP)
Not a model: Particular Programs' time-stretch/pitch-shift library (R2 faster /
R3 finer engines, formant preservation options). **GPL-2.0-or-later, or a paid
commercial license** — distributing a PWA that bundles it means either GPL
compliance for the combined work or buying the license; this is the single
biggest licensing decision in the pitch-shift path. Community WASM builds
exist and are tiny (`rubberband-wasm` npm, GPLv2; `.wasm` ~336–365 kB in
community builds; AudioWorklet real-time nodes exist in forks). Any sample
rate. Browser-feasible today, license permitting. Note OpenVINO is an
inference runtime, not a pitch shifter — it does not belong in this row.
Sources: https://github.com/breakfastquay/rubberband ·
https://www.jsdelivr.com/package/npm/rubberband-wasm

### Stable Audio Open 1.0
Text-to-audio (not audio-to-audio editing in the open release), ≤47 s stereo
44.1 kHz, 1.2B params (DiT + autoencoder + T5-base). **Gated** on HF under the
Stability AI Community License (free research/non-commercial and commercial
below a revenue threshold with registration; enterprise license above).
`model.safetensors` 4.85 GB per HF listing, plus text-encoder/VAE component
files. No verified browser ONNX pipeline. Catalog-only; companion-server if
Jon accepts the terms. "Stable Audio 3" open weights: UNVERIFIED — do not
catalog as downloadable without a primary source.
Sources: https://huggingface.co/stabilityai/stable-audio-open-1.0

### AudioLDM
Latent text-to-audio diffusion, 16 kHz mono output. Small v2
(`cvssp/audioldm-s-full-v2`, 421M params) repo is 3.37 GB of diffusers
components (UNet safetensors 740,228,912 B, CLAP text encoder 501,241,456 B,
VAE + HiFi-GAN vocoder); medium/large checkpoints are 652M/975M params
(Zenodo ckpts 4.6 GB / 7.0 GB). Model card license **CC-BY-NC-SA-4.0** —
non-commercial, share-alike. Audio conditioning exists only in the medium
checkpoint. No verified browser ONNX pipeline. Companion-server-only, and
non-commercial terms make it a poor product bet vs Stable Audio Open.
Sources: https://huggingface.co/cvssp/audioldm-s-full-v2/blob/main/README.md ·
https://zenodo.org/records/7813012

## Recommended CSV rows

Only rows with a verified direct download URL. `size_bytes` is filled only
where an exact byte count was verified; blank = host shows rounded size only
(fetch HEAD/Content-Length at import time and fill in). License strings are
short tags — keep the full notes above linked from the catalog UI.

```csv
id,name,task,runtime,license,size_bytes,download_url,homepage
spleeter-2stem-vocals-fp16,Spleeter 2-stem vocals (fp16 ONNX),separation,browser,MIT,19681017,https://huggingface.co/csukuangfj/sherpa-onnx-spleeter-2stems-fp16/resolve/main/vocals.fp16.onnx,https://github.com/deezer/spleeter
spleeter-2stem-accompaniment-fp16,Spleeter 2-stem accompaniment (fp16 ONNX),separation,browser,MIT,19681024,https://huggingface.co/csukuangfj/sherpa-onnx-spleeter-2stems-fp16/resolve/main/accompaniment.fp16.onnx,https://github.com/deezer/spleeter
spleeter-4stem-vocals-fp16,Spleeter 4-stem vocals (fp16 ONNX),separation,browser,MIT,,https://huggingface.co/Best-Practice/spleeter-4stems-onnx/resolve/main/vocals.fp16.onnx,https://huggingface.co/Best-Practice/spleeter-4stems-onnx
spleeter-4stem-drums-fp16,Spleeter 4-stem drums (fp16 ONNX),separation,browser,MIT,,https://huggingface.co/Best-Practice/spleeter-4stems-onnx/resolve/main/drums.fp16.onnx,https://huggingface.co/Best-Practice/spleeter-4stems-onnx
spleeter-4stem-bass-fp16,Spleeter 4-stem bass (fp16 ONNX),separation,browser,MIT,,https://huggingface.co/Best-Practice/spleeter-4stems-onnx/resolve/main/bass.fp16.onnx,https://huggingface.co/Best-Practice/spleeter-4stems-onnx
spleeter-4stem-other-fp16,Spleeter 4-stem other (fp16 ONNX),separation,browser,MIT,,https://huggingface.co/Best-Practice/spleeter-4stems-onnx/resolve/main/other.fp16.onnx,https://huggingface.co/Best-Practice/spleeter-4stems-onnx
uvr-mdx-net-voc-ft,UVR MDX-Net Voc_FT (ONNX),separation,browser,MIT-with-credit-UVR,66762490,https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Voc_FT.onnx,https://github.com/Anjok07/ultimatevocalremovergui
mel-band-roformer-kim-fp16,Mel-Band RoFormer Kim vocals (fp16 ONNX),separation,browser-webgpu,MIT,464050097,https://huggingface.co/audiojs/mel-roformer/resolve/main/mel-roformer.fp16.onnx,https://huggingface.co/KimberleyJSN/melbandroformer
bs-roformer-anvuew-ft1,BS-RoFormer anvuew ft1 (ckpt),separation,companion,GPL-3.0,,https://huggingface.co/anvuew/BS-RoFormer/resolve/main/bs_roformer_ft1_anvuew_sdr_12.55.ckpt,https://huggingface.co/anvuew/BS-RoFormer
bs-roformer-viperx-ep317,BS-RoFormer viperx ep317 (ckpt),separation,companion,UNLICENSED-personal-only,639331213,https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/model_bs_roformer_ep_317_sdr_12.9755.ckpt,https://github.com/ZFTurbo/Music-Source-Separation-Training
htdemucs-4s-onnx-webgpu,HTDemucs 4-stem (fp16 ONNX gz),separation,browser-webgpu,UNLICENSED-scientific-only,141601329,https://huggingface.co/aruiki/stemstudio-htdemucs-onnx/resolve/main/htdemucs_4s.opt.fp16.istft.onnx.gzbin,https://github.com/facebookresearch/demucs
htdemucs-6s-onnx-webgpu,HTDemucs 6-stem (fp16 ONNX gz),separation,browser-webgpu,UNLICENSED-scientific-only,114203693,https://huggingface.co/aruiki/stemstudio-htdemucs-onnx/resolve/main/htdemucs_6s.opt.fp16.istft.onnx.gzbin,https://github.com/facebookresearch/demucs
rvc-rmvpe-onnx,RVC RMVPE pitch extractor (ONNX),voice-conversion,companion,MIT-research-use-condition,361688443,https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/rmvpe.onnx,https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI
rvc-hubert-base,RVC HuBERT/ContentVec base,voice-conversion,companion,MIT-research-use-condition,,https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/hubert_base.pt,https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI
seed-vc-svc-44k,Seed-VC singing 44.1k DiT checkpoint,voice-conversion,companion,GPL-3.0,820865494,https://huggingface.co/Plachta/Seed-VC/resolve/main/DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth,https://github.com/Plachtaa/seed-vc
audioldm-s-full-v2-unet,AudioLDM small v2 UNet (safetensors),generation,companion,CC-BY-NC-SA-4.0,740228912,https://huggingface.co/cvssp/audioldm-s-full-v2/resolve/main/unet/diffusion_pytorch_model.safetensors,https://huggingface.co/cvssp/audioldm-s-full-v2
rubberband-wasm,Rubber Band pitch/time DSP (WASM),pitch-shift,browser,GPL-2.0-or-commercial,,https://www.jsdelivr.com/package/npm/rubberband-wasm,https://github.com/breakfastquay/rubberband
```

Deliberately excluded from the CSV (no verified ungated direct download, or no
single downloadable artifact): SAM Audio (gated), Stable Audio Open (gated),
So-VITS-SVC (no pretrained voice), htdemucs_ft bag (4 files, companion-side
assembly), Spleeter 5-stem (TF tarball only).
