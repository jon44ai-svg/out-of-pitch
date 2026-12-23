#!/usr/bin/env python3
"""Native Spleeter 2/4-stem separation for the companion (speed bundle).

Jon's phone evidence (2026-12-24): Spleeter 4-stem in the browser/APK ran
at wasmThreads=1 (no cross-origin isolation on GitHub Pages), ~10 min for
a 3:53 song even at max heaviness, because the companion allowlist had no
Spleeter route and the PWA fell back to the local engine. The companion's
onnxruntime (Termux python-onnxruntime 1.32) exposes XNNPACK + NNAPI +
CPU providers, so Spleeter runs here natively: STFT / soft mask / iSTFT in
numpy, mirroring src/engines/spleeter.ts + src/audio/stft.ts +
SegmentedEngine exactly (segment 524288, FFT 4096/hop 1024, periodic
Hann, no centering, magnitude input [2,1,512,1024], soft ratio mask
(e^2+1e-10/N)/(sum e^2+1e-10), mean-mask band extension >=1024 bins,
1 s overlap linear crossfade). No torch needed.

Threads: heaviness eco=2, balanced=4, max=6. Dimensity 7050 is
2x Cortex-A78 + 6x A55; 8 threads drags the A55s into every op, 4 is the
usual sweet spot, max=6 lets the A55s help on embarrassingly parallel
conv work without full oversubscription. Provider order XNNPACK
(intra_op_num_threads provider option; ORT intra-op pool pinned to 1 to
avoid pool contention) -> CPU (intra_op_num_threads=threads).

Usage (spawned by companion/server.mjs; run by hand the same way):
  python3 spleeter_separate.py --model-dir models/spleeter-4stems-fp16 \
      --stems vocals,drums,bass,other --input song.wav \
      --output-dir out --heaviness balanced
  python3 spleeter_separate.py --selftest   # numpy-only mask/round-trip
"""
import argparse
import json
import os
import sys
import time
import wave

import numpy as np

SEGMENT = 524288          # 512 frames * hop 1024 (FRAMES * HOP in TS)
OVERLAP = 44100           # 1 s at 44.1 kHz (SegmentedEngine.overlapSamples)
N_FFT = 4096
HOP = 1024
FRAMES = 512
BINS = 1024
PADDED = (FRAMES - 1) * HOP + N_FFT   # deinterleave zero-pad length in TS
SAMPLE_RATE = 44100
THREADS = {"eco": 2, "balanced": 4, "max": 6}
WINDOW = 0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(N_FFT) / N_FFT)  # periodic Hann


def stft(signal):
    """[PADDED] mono -> [FRAMES, N_FFT/2+1] complex, periodic Hann, no
    centering (mirrors stft() in src/audio/stft.ts)."""
    frames = np.lib.stride_tricks.sliding_window_view(signal, N_FFT)[::HOP]
    return np.fft.rfft(frames * WINDOW, axis=1)


def istft(spec, length):
    """[FRAMES, N_FFT/2+1] complex -> [length] weighted overlap-add
    (mirrors istft() in src/audio/stft.ts)."""
    frames = np.fft.irfft(spec, n=N_FFT, axis=1) * WINDOW
    out = np.zeros(length + N_FFT)
    envelope = np.zeros(length + N_FFT)
    win_sq = WINDOW * WINDOW
    for frame in range(spec.shape[0]):
        start = frame * HOP
        out[start:start + N_FFT] += frames[frame]
        envelope[start:start + N_FFT] += win_sq
    result = np.zeros(length)
    np.divide(out[:length], envelope[:length], out=result,
              where=envelope[:length] > 1e-8)
    return result


def soft_masks(estimates):
    """estimates: [N, 2, FRAMES, BINS] magnitude estimates ->
    masks [N, 2, FRAMES, BINS] summing to 1 at every bin (TS soft mask)."""
    estimates = np.asarray(estimates, dtype=np.float64)
    denom = 1e-10 + np.sum(estimates * estimates, axis=0)
    return (estimates * estimates + 1e-10 / len(estimates)) / denom


def separate_segment(segment, run_estimates):
    """segment: [frames, 2] float (<= SEGMENT). run_estimates(magnitude
    [2,1,FRAMES,BINS] float32) -> estimates [N,2,FRAMES,BINS].
    Returns [N, frames, 2] stem PCM (mirrors SpleeterEngine.separateSegment)."""
    frames = len(segment)
    padded = np.zeros((PADDED, 2))
    padded[:frames] = segment
    specs = np.stack([stft(padded[:, 0]), stft(padded[:, 1])])  # [2, FRAMES, 2049]
    magnitude = np.abs(specs[:, :, :BINS]).astype(np.float32)    # [2, FRAMES, BINS]
    estimates = np.asarray(run_estimates(magnitude[:, None, :, :]), dtype=np.float64)
    if estimates.shape[1:] != (2, FRAMES, BINS):
        raise ValueError(f"Spleeter model returned unexpected output shape {estimates.shape}.")
    masks = soft_masks(estimates)                               # [N,2,FRAMES,BINS]
    mean_mask = masks.mean(axis=3)                               # [N,2,FRAMES]
    stems = []
    for s in range(len(estimates)):
        channels = []
        for ch in range(2):
            full_mask = np.empty((FRAMES, N_FFT // 2 + 1))
            full_mask[:, :BINS] = masks[s, ch]
            full_mask[:, BINS:] = mean_mask[s, ch][:, None]
            channels.append(istft(specs[ch] * full_mask, SEGMENT)[:frames])
        stems.append(np.clip(np.stack(channels, axis=1), -1.0, 1.0))
    return np.stack(stems)


def separate(pcm, run_estimates, stem_names, on_segment=None):
    """pcm: [frames, 2] at 44.1 kHz -> {stem: [frames, 2]}.
    Segmented driver mirroring SegmentedEngine.separate (1 s overlap,
    linear crossfade weights, weight-normalized accumulation)."""
    frames = len(pcm)
    if frames == 0:
        raise ValueError("No audio to separate.")
    step = max(SAMPLE_RATE, SEGMENT - OVERLAP)
    segment_count = 1 if frames <= SEGMENT else 1 + int(np.ceil((frames - SEGMENT) / step))
    outputs = None
    weight = np.zeros(frames)
    for index in range(segment_count):
        start = index * step
        if start >= frames:
            break
        end = min(frames, start + SEGMENT)
        t0 = time.perf_counter()
        stems = separate_segment(pcm[start:end], run_estimates)
        if outputs is None:
            outputs = np.zeros((len(stem_names), frames, 2))
        weights = np.ones(end - start)
        if start > 0:
            n = min(OVERLAP, end - start)
            weights[:n] = np.minimum(weights[:n], np.arange(n) / OVERLAP)
        if end < frames:
            n = min(OVERLAP, end - start)
            tail = np.arange(end - start - n, end - start)
            weights[tail] = np.minimum(weights[tail], (end - start - tail) / OVERLAP)
        outputs[:, start:end] += stems * weights[None, :, None]
        weight[start:end] += weights
        if on_segment:
            on_segment(index, segment_count, (time.perf_counter() - t0) * 1000.0)
        if end >= frames:
            break
    result = {}
    safe = weight > 1e-6
    for s, name in enumerate(stem_names):
        out = np.zeros((frames, 2))
        out[safe] = outputs[s][safe] / weight[safe, None]
        result[name] = np.clip(out, -1.0, 1.0)
    return result


def read_wav(path):
    with wave.open(path, "rb") as wav:
        channels, width, rate, count = (
            wav.getnchannels(), wav.getsampwidth(), wav.getframerate(), wav.getnframes())
        raw = wav.readframes(count)
    if width == 2:
        data = np.frombuffer(raw, dtype="<i2").astype(np.float64) / 32768.0
    elif width == 4:
        data = np.frombuffer(raw, dtype="<i4").astype(np.float64) / 2147483648.0
    elif width == 1:
        data = (np.frombuffer(raw, dtype=np.uint8).astype(np.float64) - 128.0) / 128.0
    else:
        raise ValueError(f"Unsupported WAV sample width {width} bytes (need PCM 8/16/32-bit).")
    data = data.reshape(-1, channels)
    if channels == 1:
        data = np.repeat(data, 2, axis=1)
    elif channels > 2:
        data = data[:, :2]
    if rate != SAMPLE_RATE:
        new_len = round(len(data) * SAMPLE_RATE / rate)
        xp = np.linspace(0, len(data) - 1, len(data))
        x = np.linspace(0, len(data) - 1, new_len)
        data = np.stack([np.interp(x, xp, data[:, ch]) for ch in range(2)], axis=1)
    return data


def write_wav(path, pcm):
    ints = np.round(np.clip(pcm, -1.0, 1.0) * 32767).astype("<i2")
    with wave.open(path, "wb") as wav:
        wav.setnchannels(2)
        wav.setsampwidth(2)
        wav.setframerate(SAMPLE_RATE)
        wav.writeframes(ints.tobytes())


def selftest():
    rng = np.random.default_rng(11)
    # Mask math: masks sum to 1, stronger estimate wins.
    estimates = rng.random((4, 2, FRAMES, BINS)) + 0.01
    masks = soft_masks(estimates)
    assert np.abs(masks.sum(axis=0) - 1.0).max() < 1e-9, "masks must sum to 1"
    # Identity estimates (magnitude/N per stem) -> stems sum to the mix.
    t = np.arange(3 * SAMPLE_RATE) / SAMPLE_RATE
    song = np.stack([0.5 * np.sin(2 * np.pi * 440 * t) + 0.2 * np.sin(2 * np.pi * 1320 * t),
                     0.4 * np.sin(2 * np.pi * 660 * t)], axis=1)
    names = ["vocals", "drums", "bass", "other"]
    result = separate(song, lambda mag: np.tile(mag[:, 0] / 4.0, (4, 1, 1, 1)), names)
    assert tuple(result) == tuple(names)
    summed = sum(result.values())
    mid = slice(SAMPLE_RATE, 2 * SAMPLE_RATE)
    err = np.abs(summed[mid] - song[mid]).max()
    assert err < 0.02, f"identity round-trip error {err}"
    print(f"selftest ok (round-trip err {err:.2e})")


def make_sessions(ort, model_paths, threads):
    """XNNPACK first (its own thread pool), CPU fallback. Returns
    (sessions, provider_label)."""
    available = ort.get_available_providers()
    attempts = []
    if "XnnpackExecutionProvider" in available:
        attempts.append(("XNNPACK", [("XnnpackExecutionProvider",
                                       {"intra_op_num_threads": threads}),
                                      "CPUExecutionProvider"], 1))
    attempts.append(("CPU", ["CPUExecutionProvider"], threads))
    last_error = None
    for label, providers, intra in attempts:
        try:
            sessions = []
            for path in model_paths:
                options = ort.SessionOptions()
                options.intra_op_num_threads = intra
                options.inter_op_num_threads = 1
                sessions.append(ort.InferenceSession(path, options, providers=providers))
            actual = sessions[0].get_providers()
            return sessions, f"{label} ({','.join(actual)})"
        except Exception as err:  # provider present but session create failed
            last_error = err
            print(f"provider {label} failed ({err}); trying next", flush=True)
    raise RuntimeError(f"No ONNX Runtime provider could load Spleeter: {last_error}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir")
    parser.add_argument("--stems", help="comma-separated stem names, file per stem")
    parser.add_argument("--input")
    parser.add_argument("--output-dir")
    parser.add_argument("--heaviness", default="balanced", choices=tuple(THREADS))
    parser.add_argument("--threads", type=int, help="override heaviness thread count")
    parser.add_argument("--selftest", action="store_true")
    args = parser.parse_args(argv)
    if args.selftest:
        selftest()
        return 0
    if not (args.model_dir and args.stems and args.input and args.output_dir):
        parser.error("--model-dir, --stems, --input and --output-dir are required")
    try:
        import onnxruntime as ort
    except ImportError:
        print("onnxruntime is not installed for this Python. Android/Termux: "
              "pkg install python-onnxruntime python-numpy. Computer: pip install onnxruntime numpy.",
              file=sys.stderr)
        return 3
    stem_names = [s.strip() for s in args.stems.split(",") if s.strip()]
    model_paths = [os.path.join(args.model_dir, f"{name}.fp16.onnx") for name in stem_names]
    for path in model_paths:
        if not os.path.exists(path):
            print(f"Spleeter model file missing: {path}", file=sys.stderr)
            return 4
    threads = args.threads or THREADS[args.heaviness]
    sessions, provider = make_sessions(ort, model_paths, threads)
    input_names = [s.get_inputs()[0].name for s in sessions]
    print(f"spleeter provider={provider} threads={threads} heaviness={args.heaviness} "
          f"stems={','.join(stem_names)}", flush=True)

    def run_estimates(magnitude):
        return np.stack([
            session.run(None, {input_names[i]: magnitude})[0][:, 0]
            for i, session in enumerate(sessions)
        ])

    segment_ms = []

    def on_segment(index, count, ms):
        segment_ms.append(ms)
        print(f"segment {index + 1}/{count} {ms:.0f}ms", flush=True)

    pcm = read_wav(args.input)
    started = time.perf_counter()
    stems = separate(pcm, run_estimates, stem_names, on_segment)
    os.makedirs(args.output_dir, exist_ok=True)
    for name in stem_names:
        write_wav(os.path.join(args.output_dir, f"{name}.wav"), stems[name])
    median_ms = float(np.median(segment_ms)) if segment_ms else 0.0
    meta = {
        "engine": "spleeter-companion",
        "provider": provider,
        "threads": threads,
        "heaviness": args.heaviness,
        "segments": len(segment_ms),
        "segmentMsMedian": round(median_ms),
        "totalMs": round((time.perf_counter() - started) * 1000),
    }
    print("meta " + json.dumps(meta), flush=True)
    print("stems: " + ",".join(stem_names), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
