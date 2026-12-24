# Termux setup changelog — Jon's realme 11 Pro+ (Dimensity 7050)

## 2026-12-24 (v0.7.35 Whisper transcription)
- No new Termux packages: Whisper runs on the already-installed
  `python-onnxruntime` + `python-numpy` via companion/whisper_transcribe.py
  (faster-whisper impossible — CTranslate2 has no Android wheels;
  whisper.cpp has no Termux package yet)
- Model files download on first transcription into
  ~/.cache/out-of-pitch-companion/models/whisper-{base,tiny}/ (~77/41 MB,
  sha256-checked); companion update needed: UPDATE=1 zsh ~/companion-termux.zsh

## 2026-12-24 v0.7.27 companion (cleanup models)
- No new Termux packages. Companion 0.7.27 allowlists FoxJoy VR cleanup
  models via existing audio-separator: UVR-DeNoise-Lite.pth (~18 MB),
  UVR-DeEcho-DeReverb.pth (~224 MB), UVR-De-Echo-Aggressive.pth
  (~127 MB), downloaded by audio-separator into
  ~/.cache/out-of-pitch-companion/models on first run of each.
  Update: UPDATE=1 zsh ~/companion-termux.zsh

## 2026-12-24 v0.7.24 companion
- No new Termux packages. Companion gains /jobs API (progress/cancel) and Mel-Band RoFormer Kim (vocals_mel_band_roformer.ckpt, ~913 MB downloaded by audio-separator into ~/.cache/out-of-pitch-companion/models on first Mel-Band run; est. 10-15 min eco, plug in). Update: UPDATE=1 zsh ~/companion-termux.zsh

## 2026-12-24 v0.7.23 (roadmap #8 MDX variants + KARA_2)
- Companion 0.7.23: mdx_separate.py parameterised (n_fft/compensate/
  primary+residual stems); Inst HQ 3, Kim Vocal 2, KARA 2 run natively
  via python-onnxruntime+numpy (no torch/audio-separator), models
  download on first run into models/<id>/ sha256-pinned (63.7/63.7/
  50.3 MiB). No new Termux packages. Update: UPDATE=1 zsh
  ~/companion-termux.zsh. Old companion 501s the new model ids and the
  app falls back to local separation.

Updated on change. Newest first.
## 2026-12-24 v0.7.21 Voc_FT_4x companion route
- Companion VERSION 0.7.21: Voc_FT 4x fast vocals runs natively in
  the companion (mdx_separate.py, onnxruntime XNNPACK->CPU + numpy, no
  torch; 9 MB model downloads on first run to
  ~/.cache/out-of-pitch-companion/models/voc-ft-4x/, sha256-pinned).
  Update: UPDATE=1 zsh ~/companion-termux.zsh. No new Termux packages.
## 2026-12-24 v0.7.20 speed bundle (companion)
- Companion VERSION 0.7.20: Spleeter 2/4-stem runs natively in the
  companion (spleeter_separate.py, onnxruntime XNNPACK->CPU + numpy, no
  torch; models download on first run to ~/.cache/out-of-pitch-companion/
  models/spleeter-*/). Update: UPDATE=1 zsh ~/companion-termux.zsh
- Native thread pools capped at 4 (OMP/MKL/OPENBLAS/NUMEXPR env for
  audio-separator children; SCNet ORT intra-op 8->4, eco 2; Spleeter
  eco 2 / balanced 4 / max 6) -- Dimensity 7050 A55 drag.
- No new Termux packages; python-onnxruntime 1.32 providers on device:
  NNAPI, XNNPACK, CPU (verified by Jon 2026-12-24).

## 2026-12-24 — roadmap #3a (v0.7.16): HTDemucs quality tier via companion
- Companion `/separate` is allowlist-only now (htdemucs.yaml + MDX files;
  unknown model = 501, no arbitrary downloads). HTDemucs runs through
  audio-separator in ~/oop-venv (torch already verified); heaviness maps
  to --demucs_shifts 1/2/4, --demucs_overlap 0.25. First run downloads
  the ~80 MB checkpoint into ~/.cache/out-of-pitch-companion/models.
  No new Termux packages needed.
- To pick this up on the phone: `UPDATE=1 zsh ~/companion-termux.zsh`
  (companion VERSION 0.7.16; auto-update also notices). Then in the PWA
  pick "HTDemucs 4-stem" under Companion quality and Separate.
- Unverified on phone: demucs arch import under Termux torch, real
  timing/RAM/thermals (est. 3-5 min/song).

## 2026-12-23 night — bug #7 fix (v0.7.1): SCNet companion via onnxruntime
- SCNet 4-stem companion separation no longer needs torch/audio-separator:
  companion runs it natively (`companion/scnet_separate.py`) with Termux
  `python-onnxruntime` + `python-numpy` (already installed). Model downloads
  once (~12 MB, sha256-checked) to `~/.cache/out-of-pitch-companion/models`.
- Companion now finds audio-separator in `~/oop-venv` (not only PATH) and
  uses `~/.cache/out-of-pitch-companion/tmp` instead of `/tmp`.
- To pick this up on the phone: `UPDATE=1 zsh ~/companion-termux.zsh`
  (now also restarts the running companion; setup script checks/installs
  python-onnxruntime + python-numpy). PWA falls back to browser separation
  if the companion cannot separate.

## 2026-12-23 22:27 — step7 verified
- TUR prebuilt wheels installed; Separator import OK; librosa 1.1.0;
  numba present but llvmlite 0.49 < required 0.50 (optional, librosa works)
- audio-separator runs in companion; model dir must be under HOME cache
  (--model_file_dir), default /tmp fails in Termux

## 2026-12-23 evening — native companion separation (torch on Android)
- Python: Termux system Python **3.14.11** (`/data/data/com.termux/files/usr/bin/python3`)
- uv: installed; rule learned — `uv tool install` isolated envs resolve from
  PyPI and FAIL for torch/onnxruntime (no Android wheels). Use
  `uv venv --python $(command -v python3) --system-site-packages ~/oop-venv`
  + `uv pip install --python ~/oop-venv/bin/python --no-deps ...`
  (uv resolver ignores system-site-packages, so torch-dependent packages
  must be --no-deps; install one-by-one so native build failures don't
  abort the batch; `UV_LINK_MODE=copy` to silence hardlink warning)
- Termux packages installed:
  - `python-torch` 2.15.0, `python-torchaudio` 2.11.1, `python-torchcodec` 0.17.0-3
    (torch imports, 8 threads)
  - `python-onnxruntime` 1.32.0 (+ `onnxruntime` lib, libre2, libandroid-complex-math)
  - `python-numpy` 2.5.5, `python-scipy` 1.18.1 (tur repo)
  - `ffmpeg` 9.1-6 (fixed missing `libjxl` — pkg install libjxl)
  - NOT packaged: python-numba, python-scikit-learn
- pip/uv packages (~/oop-venv): audio-separator 0.49.1 (--no-deps);
  deps one-by-one (step5): audioop-lts, beartype, diffq, einops, julius,
  librosa, ml_collections, onnx-weekly, onnx2torch-py313, pydub, pyyaml,
  requests, resampy, rotary-embedding-torch, samplerate, six, soundfile,
  tqdm, audioread, pooch, lazy_loader, msgpack, decorator, joblib,
  threadpoolctl, urllib3, certifi, charset-normalizer, idna, absl-py,
  cffi, pycparser (pending step5 result)
- Cannot build on Android: llvmlite (unsupported platform), soxr
  (dlopen PyExc_ImportError) — soxr stubbed, librosa falls back to resampy
- Orphans noted (apt autoremove candidates): electron43, pipewire, lv2, etc.
- Scripts: ~/companion-termux.zsh, ~/run-latest.zsh (newest script from
  Downloads incl. /storage/emulated/0/Download, logs by logical == step ==
  segments + summary back to Downloads), torch-android-step{2,3,4,5}.zsh
- Companion: UPDATE=1 zsh ~/companion-termux.zsh updates code+yt-dlp
  (curl resume bug fixed v0.4.4: GitHub tarball has no byte ranges)

## 2026-12-23 earlier
- Companion running in Termux: Node server on localhost:8787, yt-dlp via
  `uv tool install` (cached wheels), repo tarball in ~/.cache/out-of-pitch-companion
- Termux has no /tmp, no /usr/bin/env: use ~/ paths, `zsh script.zsh`
- Downloads = ~/storage/downloads -> /storage/emulated/0/Download
