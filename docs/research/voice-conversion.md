# Voice conversion (roadmap #16) — feasibility verdict, 2026-12-24

Scoped research for v0.7.32. Question: can RVC or Seed-VC run as an
allowlisted companion job in Termux on Jon's realme 11 Pro+ (Dimensity
7050, 12 GB, Android 15, Termux python-torch/onnxruntime, no root)?

**Verdict: no clean route today. No fake button shipped.** Catalog
entries (`rvc`, `seed-vc`, `so-vits-svc` in `public/models.csv`) now
carry the honest status. This doc is the spike plan if it is revisited.

## RVC (Retrieval-based Voice Conversion)

- License: MIT code; base weights trained on VCTK; per-voice community
  weights have their own (often unstated) terms — user-supplied only.
- Stack: HuBERT content encoder (~190 MB) + RMVPE F0 (ONNX 361.7 MB in
  catalog) + per-voice generator (~73 MB at 40k) + faiss index.
  Base stack ~620 MB before any voice model.
- Install reality: current upstream targets **Python 3.12 x64**
  (Ubuntu 24.04 / Windows), requirements split by CUDA/CPU. Native
  deps include faiss-cpu, fairseq, pyworld, praat-parselmouth, numba —
  none publish Android/Termux wheels; PyPI has no Android torch either
  (companion uses Termux `python-torch`). Building faiss+fairseq+
  pyworld from source in Termux is a multi-hour, likely-to-fail port,
  not an install step we can hand Jon.
- CPU time (est., unmeasured): inference is small (73 MB generator),
  but HuBERT + RMVPE feature extraction dominates. On 2×A78+6×A55 a
  4-min vocal stem is plausibly 5–15 min if it ran at all. Estimate
  only — no Termux build exists to measure.

## Seed-VC

- License: **GPL-3.0** code and weights. Running it as a separate
  user-installed companion process is the only posture we would use;
  never bundled/linked into the app.
- Upstream archived/read-only (Nov 2025), pins torch 2.4.0 /
  transformers 4.46.3 / numpy 1.26.4 — conflicts with the companion's
  Termux torch 2.15 / Python 3.14. transformers itself is pure Python,
  but the pinned stack around it is not.
- Size: 1.5–2.5 GB of weights per tier (DiT checkpoint + XLSR/Whisper
  content encoder + BigVGAN/HIFT vocoder); singing tier checkpoint
  alone 820.9 MB.
- CPU time (est.): diffusion transformer, 10–50 steps. Reference
  numbers are RTX 3060 Laptop (150 ms per 0.18 s chunk, tiny tier).
  Phone CPU is roughly 1–2 orders of magnitude behind that GPU for
  this workload: a 4-min stem plausibly lands at **30 min to several
  hours**. Not a usable companion job.

## What would change the verdict

1. **ONNX-exported RVC inference** (HuBERT + RMVPE + generator all
   ONNX): companion already runs ORT XNNPACK natively
   (spleeter/mdx scripts). If a maintained export exists with pinned
   hashes, the job API shape is: vocal stem WAV in → converted WAV
   out, allowlisted voice model file supplied by the user. Spike:
   verify export provenance/license, measure one segment on VM ORT,
   then Termux. Est. spike 60–90 min before any UI.
2. **Cloud tier** (Modal/RunPod, BYOK): Seed-VC/RVC on a rented GPU
   is seconds-to-a-minute per song at ~$0.01 — same integration shape
   as the researched cloud separation tier. GPL posture: user's own
   account/container, nothing bundled.
3. A maintained Android-native VC runtime (NCNN/ORT) with permissive
   weights — none verified as of 2026-12-24.

Until one of those lands, voice conversion stays catalogued-only with
the reason shown in the Models tab.
