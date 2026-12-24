#!/usr/bin/env python3
"""Native MDX-Net separation for the companion (v0.7.21, Voc_FT_4x).

Dichroic Voc_FT_4x (KTibow, MIT) is a pruned/distilled UVR Voc_FT:
9 MB fp16 ONNX, input/output [1,4,2048,512] fp32, n_fft 7680,
hop 1024 @44.1 kHz, ~11.8 kHz ceiling (bins above dim_f stay in the
accompaniment), compensate 1.021. audio-separator does not know these
dims, so the companion runs it directly via onnxruntime (XNNPACK ->
CPU) + numpy STFT/iSTFT, mirroring src/engines/mdx.ts +
src/audio/stft.ts + SegmentedEngine (segment dim_t*hop, periodic Hann,
no centering, 1 s overlap linear crossfade). No torch needed.
Parameterised (--dim-f/--dim-t) so future MDX variants reuse it.

Threads: heaviness eco=2, balanced=4, max=6 (Dimensity 7050:
2x Cortex-A78 + 6x A55; see spleeter_separate.py).

Usage (spawned by companion/server.mjs; run by hand the same way):
  python3 mdx_separate.py --model models/voc-ft-4x/Voc_FT_4x_fp16.onnx \
      --dim-f 2048 --dim-t 512 --input song.wav --output-dir out \
      --heaviness balanced
  python3 mdx_separate.py --selftest   # numpy-only round-trip
"""
import argparse
import json
import os
import sys
import time
import wave

import numpy as np

N_FFT = 7680
HOP = 1024
COMPENSATE = 1.021
OVERLAP = 44100           # 1 s at 44.1 kHz (SegmentedEngine.overlapSamples)
SAMPLE_RATE = 44100
THREADS = {"eco": 2, "balanced": 4, "max": 6}
WINDOW = 0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(N_FFT) / N_FFT)  # periodic Hann


def stft(signal, dim_t):
    """[padded] mono -> [dim_t, N_FFT/2+1] complex (mirrors stft() in
    src/audio/stft.ts: periodic Hann, no centering)."""
    frames = np.lib.stride_tricks.sliding_window_view(signal, N_FFT)[::HOP]
    spec = np.fft.rfft(frames * WINDOW, axis=1)
    if len(spec) < dim_t:
        spec = np.pad(spec, ((0, dim_t - len(spec)), (0, 0)))
    return spec[:dim_t]


def istft(spec, length):
    """[dim_t, N_FFT/2+1] complex -> [length] weighted overlap-add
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


def separate_segment(segment, run_model, dim_f, dim_t):
    """segment: [frames, 2] float (<= dim_t*HOP). run_model(input
    [1,4,dim_f,dim_t] float32) -> same shape. Returns [2, frames, 2]
    (vocals, accompaniment), mirroring MdxEngine.separateSegment."""
    frames = len(segment)
    segment_samples = dim_t * HOP
    padded = np.zeros(((dim_t - 1) * HOP + N_FFT, 2))
    padded[:frames] = segment
    specs = np.stack([stft(padded[:, 0], dim_t), stft(padded[:, 1], dim_t)])
    # [2, dim_t, bins] -> input [1, 4, dim_f, dim_t]: ch0 re, ch0 im, ch1 re, ch1 im
    band = specs[:, :, :dim_f]
    model_input = np.empty((1, 4, dim_f, dim_t), dtype=np.float32)
    for ch in range(2):
        model_input[0, ch * 2] = band[ch].real.T
        model_input[0, ch * 2 + 1] = band[ch].imag.T
    output = np.asarray(run_model(model_input), dtype=np.float64)
    if output.shape != (1, 4, dim_f, dim_t):
        raise ValueError(f"MDX model returned unexpected output shape {output.shape}.")
    stems = []
    vocal_channels, accomp_channels = [], []
    for ch in range(2):
        vocal_spec = np.zeros_like(specs[ch])
        vocal_spec[:, :dim_f] = (
            output[0, ch * 2].T + 1j * output[0, ch * 2 + 1].T) * COMPENSATE
        vocal_channels.append(istft(vocal_spec, segment_samples)[:frames])
        accomp_channels.append(istft(specs[ch] - vocal_spec, segment_samples)[:frames])
    for channels in (vocal_channels, accomp_channels):
        stems.append(np.clip(np.stack(channels, axis=1), -1.0, 1.0))
    return np.stack(stems)


def separate(pcm, run_model, dim_f, dim_t, on_segment=None):
    """pcm: [frames, 2] at 44.1 kHz -> {vocals, accompaniment}.
    Segmented driver mirroring SegmentedEngine.separate."""
    frames = len(pcm)
    if frames == 0:
        raise ValueError("No audio to separate.")
    segment_samples = dim_t * HOP
    step = max(SAMPLE_RATE, segment_samples - OVERLAP)
    segment_count = 1 if frames <= segment_samples else \
        1 + int(np.ceil((frames - segment_samples) / step))
    outputs = np.zeros((2, frames, 2))
    weight = np.zeros(frames)
    for index in range(segment_count):
        start = index * step
        if start >= frames:
            break
        end = min(frames, start + segment_samples)
        t0 = time.perf_counter()
        stems = separate_segment(pcm[start:end], run_model, dim_f, dim_t)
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
    for s, name in enumerate(("vocals", "accompaniment")):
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
    # Identity-ish model: vocals = input / compensate -> vocals ~= mix
    # below the ceiling, accompaniment ~= only above-ceiling energy.
    t = np.arange(3 * SAMPLE_RATE) / SAMPLE_RATE
    song = np.stack([0.5 * np.sin(2 * np.pi * 440 * t) + 0.2 * np.sin(2 * np.pi * 15000 * t),
                     0.4 * np.sin(2 * np.pi * 660 * t)], axis=1)
    result = separate(song, lambda x: x / COMPENSATE, 2048, 512)
    assert tuple(result) == ("vocals", "accompaniment")
    summed = result["vocals"] + result["accompaniment"]
    mid = slice(SAMPLE_RATE, 2 * SAMPLE_RATE)
    err = np.abs(summed[mid] - song[mid]).max()
    assert err < 0.02, f"identity round-trip error {err}"
    # 15 kHz tone is above the 11.8 kHz ceiling: mostly accompaniment.
    voc_hf = np.abs(result["vocals"][mid, 0]).max()
    assert voc_hf < 0.56, f"above-ceiling leak into vocals {voc_hf}"
    print(f"selftest ok (round-trip err {err:.2e})")


def make_session(ort, model_path, threads):
    """XNNPACK first (its own thread pool), CPU fallback."""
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
            options = ort.SessionOptions()
            options.intra_op_num_threads = intra
            options.inter_op_num_threads = 1
            session = ort.InferenceSession(model_path, options, providers=providers)
            return session, f"{label} ({','.join(session.get_providers())})"
        except Exception as err:
            last_error = err
            print(f"provider {label} failed ({err}); trying next", flush=True)
    raise RuntimeError(f"No ONNX Runtime provider could load the MDX model: {last_error}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model")
    parser.add_argument("--dim-f", type=int, default=2048)
    parser.add_argument("--dim-t", type=int, default=512)
    parser.add_argument("--input")
    parser.add_argument("--output-dir")
    parser.add_argument("--heaviness", default="balanced", choices=tuple(THREADS))
    parser.add_argument("--threads", type=int, help="override heaviness thread count")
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
    if not os.path.exists(args.model):
        print(f"MDX model file missing: {args.model}", file=sys.stderr)
        return 4
    threads = args.threads or THREADS[args.heaviness]
    session, provider = make_session(ort, args.model, threads)
    input_name = session.get_inputs()[0].name
    print(f"mdx provider={provider} threads={threads} heaviness={args.heaviness} "
          f"dim_f={args.dim_f} dim_t={args.dim_t}", flush=True)

    def run_model(model_input):
        return session.run(None, {input_name: model_input})[0]

    segment_ms = []

    def on_segment(index, count, ms):
        segment_ms.append(ms)
        print(f"segment {index + 1}/{count} {ms:.0f}ms", flush=True)

    pcm = read_wav(args.input)
    started = time.perf_counter()
    stems = separate(pcm, run_model, args.dim_f, args.dim_t, on_segment)
    os.makedirs(args.output_dir, exist_ok=True)
    for name, stem in stems.items():
        write_wav(os.path.join(args.output_dir, f"{name}.wav"), stem)
    median_ms = float(np.median(segment_ms)) if segment_ms else 0.0
    meta = {
        "engine": "mdx-companion",
        "provider": provider,
        "threads": threads,
        "heaviness": args.heaviness,
        "segments": len(segment_ms),
        "segmentMsMedian": round(median_ms),
        "totalMs": round((time.perf_counter() - started) * 1000),
    }
    print("meta " + json.dumps(meta), flush=True)
    print("stems: " + ", ".join(stems), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
