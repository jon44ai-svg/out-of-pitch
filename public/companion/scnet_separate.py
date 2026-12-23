#!/usr/bin/env python3
"""Native SCNet / SCNet-large 4-stem separation for the companion.

Bug #7 ("Android unsupported"): companion separation used to route every
model to audio-separator, which (a) is not an SCNet runner at all and
(b) pulls torch, so on Jon's phone it dead-ended even after he installed
Termux python-torch + audio-separator into ~/oop-venv. SCNet's int8 ONNX
graph needs only onnxruntime + numpy -- both are Termux packages
(python-onnxruntime, python-numpy), no torch -- so the companion runs
SCNet itself here, mirroring src/engines/scnet.ts exactly (demix
normalization, 11 s segments, reflect padding, linear fade weights,
n_fft 4096 / hop 1024 unwindowed centered STFT scaled 1/sqrt(4096)).

Usage (spawned by companion/server.mjs; run by hand the same way):
  python3 scnet_separate.py --model scnet.int8.onnx --input song.wav \
      --output-dir out --heaviness eco
  python3 scnet_separate.py --selftest   # numpy-only pack/unpack check
"""
import argparse
import json
import os
import sys
import time
import wave

import numpy as np

SEGMENT = 485100          # 11 s @ 44.1 kHz
PADDED = 486400           # segment zero-padded right by 1,300 (SCNet.forward)
N_FFT = 4096
HOP = 1024
BINS = 2049
FRAMES = 476
SCALE = 1.0 / np.sqrt(N_FFT)
STEMS = ("drums", "bass", "other", "vocals")
SAMPLE_RATE = 44100


def pack_segment(segment):
    """Stereo segment [SEGMENT, 2] -> graph input [1, 4, BINS, FRAMES]
    (L re, L im, R re, R im)."""
    padded = np.zeros((PADDED, 2), dtype=np.float64)
    padded[:SEGMENT] = segment
    # Centered STFT: reflect-pad by N_FFT/2 on both sides (torch reflect,
    # endpoint not repeated -- numpy 'reflect' matches).
    centered = np.pad(padded, ((N_FFT // 2, N_FFT // 2), (0, 0)), mode="reflect")
    frames = np.lib.stride_tricks.sliding_window_view(centered, N_FFT, axis=0)[::HOP]
    # frames: [FRAMES, 2, N_FFT]
    spec = np.fft.rfft(frames, axis=2) * SCALE          # [FRAMES, 2, BINS]
    out = np.empty((1, 4, BINS, FRAMES), dtype=np.float32)
    for ch in range(2):
        out[0, ch * 2] = spec[:, ch].real.T
        out[0, ch * 2 + 1] = spec[:, ch].imag.T
    return out


def unpack_segment(output):
    """Graph output [1, 16, BINS, FRAMES] -> {stem: [SEGMENT, 2]}."""
    if output.size < 16 * BINS * FRAMES:
        raise ValueError(
            f"SCNet model returned unexpected output size ({output.size} < {16 * BINS * FRAMES}).")
    result = {}
    for s, name in enumerate(STEMS):
        channels = []
        for ch in range(2):
            re = output[0, s * 4 + ch * 2].astype(np.float64)      # [BINS, FRAMES]
            im = output[0, s * 4 + ch * 2 + 1].astype(np.float64)
            spec = (re + 1j * im).T                                # [FRAMES, BINS]
            frames = np.fft.irfft(spec, n=N_FFT, axis=1) / SCALE   # undo forward scale
            acc = np.zeros(PADDED + N_FFT)
            envelope = np.zeros(PADDED + N_FFT)
            for frame in range(FRAMES):
                start = frame * HOP
                acc[start:start + N_FFT] += frames[frame]
                envelope[start:start + N_FFT] += 1.0
            idx = np.arange(SEGMENT) + N_FFT // 2                  # undo centering
            channels.append(np.where(envelope[idx] > 0, acc[idx] / np.maximum(envelope[idx], 1e-9), 0.0))
        result[name] = np.stack(channels, axis=1)
    return result


def reflect_indices(index, length):
    if length <= 1:
        return np.zeros_like(index)
    period = 2 * (length - 1)
    i = np.mod(index, period)
    return np.where(i >= length, period - i, i)


def separate(pcm, run_segment, heaviness="eco"):
    """pcm: [frames, 2] float at 44.1 kHz. run_segment(spec)->spec.
    Mirrors ScnetEngine.separate in src/engines/scnet.ts."""
    frames = len(pcm)
    if frames == 0:
        raise ValueError("No audio to separate.")
    step = round(SEGMENT * (0.5 if heaviness == "eco" else 0.25))
    mono = pcm.mean(axis=1)
    mean = mono.mean()
    std = mono.std() or 1.0
    normalized = (pcm - mean) / std

    pad = SEGMENT - step if frames > 2 * (SEGMENT - step) else 0
    reflect = pad > 0 or frames > SEGMENT / 2
    starts = []
    start = -pad
    while True:
        starts.append(start)
        if start + SEGMENT >= frames + pad:
            break
        start += step

    outputs = {name: np.zeros_like(normalized) for name in STEMS}
    weight = np.zeros(frames)
    fade = SEGMENT // 10
    for seg_idx, start in enumerate(starts):
        idx = start + np.arange(SEGMENT)
        if reflect:
            segment = normalized[reflect_indices(idx, frames)]
        else:
            segment = np.zeros((SEGMENT, 2))
            valid = (idx >= 0) & (idx < frames)
            segment[valid] = normalized[idx[valid]]
        stems = unpack_segment(run_segment(pack_segment(segment)))
        w = np.ones(SEGMENT)
        if seg_idx > 0:
            w[:fade] = np.minimum(w[:fade], np.arange(fade) / (fade - 1))
        if seg_idx < len(starts) - 1:
            w[SEGMENT - fade:] = np.minimum(
                w[SEGMENT - fade:], (SEGMENT - 1 - np.arange(SEGMENT - fade, SEGMENT)) / (fade - 1))
        pos = idx
        valid = (pos >= 0) & (pos < frames)
        weight[pos[valid]] += w[valid]
        for name in STEMS:
            outputs[name][pos[valid]] += stems[name][valid] * w[valid, None]
        print(f"segment {seg_idx + 1}/{len(starts)}", flush=True)

    result = {}
    safe = weight > 1e-6
    for name in STEMS:
        pcm_out = np.zeros_like(normalized)
        pcm_out[safe] = np.clip((outputs[name][safe] / weight[safe, None]) * std, -1.0, 1.0)
        result[name] = pcm_out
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
        # Linear resample to 44.1 kHz (the PWA sends the song's own rate;
        # the browser engine rejects non-44.1k, the companion just adapts).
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
    rng = np.random.default_rng(7)
    t = np.arange(SEGMENT) / SAMPLE_RATE
    segment = np.stack([0.5 * np.sin(2 * np.pi * 440 * t),
                        0.4 * np.sin(2 * np.pi * 660 * t)], axis=1)
    spec = pack_segment(segment)
    assert spec.shape == (1, 4, BINS, FRAMES), spec.shape
    out = np.zeros((1, 16, BINS, FRAMES), dtype=np.float32)
    for s in range(4):
        out[0, s * 4:(s + 1) * 4] = spec[0] / 4.0
    stems = unpack_segment(out)
    assert tuple(stems) == STEMS
    summed = sum(stems.values())
    mid = slice(SAMPLE_RATE, -SAMPLE_RATE)
    err = np.abs(summed[mid] - segment[mid]).max()
    assert err < 0.01, f"pack/unpack round-trip error {err}"
    # Full demix with identity graph (stems = mix/4) reconstructs a short song.
    song = segment[:3 * SAMPLE_RATE]
    result = separate(song, lambda s: np.tile(s / 4.0, (1, 4, 1, 1)), "eco")
    summed = sum(result.values())
    err = np.abs(summed[SAMPLE_RATE:2 * SAMPLE_RATE] - song[SAMPLE_RATE:2 * SAMPLE_RATE]).max()
    assert err < 0.05, f"demix round-trip error {err}"
    print(f"selftest ok (round-trip err {err:.2e})")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model")
    parser.add_argument("--input")
    parser.add_argument("--output-dir")
    parser.add_argument("--heaviness", default="eco", choices=("eco", "balanced", "max"))
    parser.add_argument("--selftest", action="store_true")
    args = parser.parse_args(argv)
    if args.selftest:
        selftest()
        return 0
    if not (args.model and args.input and args.output_dir):
        parser.error("--model, --input and --output-dir are required")
    try:
        import onnxruntime as ort
    except ImportError:
        print("onnxruntime is not installed for this Python. Android/Termux: "
              "pkg install python-onnxruntime python-numpy. Computer: pip install onnxruntime numpy.",
              file=sys.stderr)
        return 3
    # Speed bundle: cap threads at 4 (was cpu_count=8 on Jon's Dimensity
    # 7050, dragging 6 slow A55s into every op); eco uses 2.
    threads = 2 if args.heaviness == "eco" else 4
    options = ort.SessionOptions()
    options.intra_op_num_threads = threads
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(args.model, options, providers=["CPUExecutionProvider"])
    input_name = session.get_inputs()[0].name
    print(f"scnet provider=CPU threads={threads} heaviness={args.heaviness}", flush=True)
    pcm = read_wav(args.input)
    started = time.perf_counter()
    stems = separate(pcm, lambda spec: session.run(None, {input_name: spec})[0], args.heaviness)
    os.makedirs(args.output_dir, exist_ok=True)
    for name in STEMS:
        write_wav(os.path.join(args.output_dir, f"{name}.wav"), stems[name])
    print("meta " + json.dumps({
        "engine": "scnet-companion", "provider": "CPU", "threads": threads,
        "heaviness": args.heaviness,
        "totalMs": round((time.perf_counter() - started) * 1000),
    }), flush=True)
    print("stems: " + ",".join(STEMS), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
