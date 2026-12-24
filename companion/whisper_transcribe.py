#!/usr/bin/env python3
"""Whisper lyrics transcription for the out-of-pitch companion.

Route choice (verified 2026-12-24): faster-whisper needs CTranslate2,
which publishes no Android wheels, so it cannot run in Termux.
whisper.cpp has no Termux package yet (termux-packages PR open) and
would make Jon compile C++ on the phone. The companion already runs
onnxruntime+numpy in Termux (SCNet/Spleeter/MDX), so Whisper runs as
ONNX graphs here: Xenova/whisper-{tiny,base} quantized encoder +
merged decoder (OpenAI Whisper weights, MIT; conversion repo
apache-2.0), downloaded on first use by the companion server with
sha256 pins. This script is the decode loop: log-mel front end,
greedy decoding with Whisper's timestamp rules, 30 s windows.

Usage:
  whisper_transcribe.py --model-dir DIR --input song.wav \
      [--language auto|en|he|...] [--threads 4]

Input WAV: 16-bit PCM (the PWA sends 16 kHz mono; any rate/channels
are downmixed/resampled here). Progress lines `progress {json}` go to
stdout; the final line is `result {json}` with segments
[{startSec,endSec,text}], detected language and timings. Segment
times are Whisper timestamp tokens (0.02 s resolution), offset per
30 s window -- good enough for karaoke lines, not word-accurate.
"""
import argparse
import json
import sys
import time
import wave

import numpy as np

SAMPLE_RATE = 16000
WINDOW_SAMPLES = 30 * SAMPLE_RATE
N_FFT = 400
HOP = 160
N_MELS = 80
# Whisper special tokens (multilingual tiny/base share the vocab).
EOT = 50257
SOT = 50258
TRANSCRIBE = 50359
NO_SPEECH = 50362
TIMESTAMP_BEGIN = 50364  # <|0.00|>; each step is 0.02 s
MAX_TOKENS_PER_WINDOW = 224
# generation_config.json of Xenova/whisper-base (same for tiny).
SUPPRESS_TOKENS = [
    1, 2, 7, 8, 9, 10, 14, 25, 26, 27, 28, 29, 31, 58, 59, 60, 61, 62,
    63, 90, 91, 92, 93, 359, 503, 522, 542, 873, 893, 902, 918, 922,
    931, 1350, 1853, 1982, 2460, 2627, 3246, 3253, 3268, 3536, 3846,
    3961, 4183, 4667, 6585, 6647, 7273, 9061, 9383, 10428, 10929,
    11938, 12033, 12331, 12562, 13793, 14157, 14635, 15265, 15618,
    16553, 16604, 18362, 18956, 20075, 21675, 22520, 26130, 26161,
    26435, 28279, 29464, 31650, 32302, 32470, 36865, 42863, 47425,
    49870, 50254, 50258, 50358, 50359, 50360, 50361, 50362, 50363,
]
BEGIN_SUPPRESS = [220, EOT]
# lang_to_id from generation_config.json (99 languages).
LANG_TO_ID = {
    "en": 50259, "zh": 50260, "de": 50261, "es": 50262, "ru": 50263,
    "ko": 50264, "fr": 50265, "ja": 50266, "pt": 50267, "tr": 50268,
    "pl": 50269, "ca": 50270, "nl": 50271, "ar": 50272, "sv": 50273,
    "it": 50274, "id": 50275, "hi": 50276, "fi": 50277, "vi": 50278,
    "he": 50279, "uk": 50280, "el": 50281, "ms": 50282, "cs": 50283,
    "ro": 50284, "da": 50285, "hu": 50286, "ta": 50287, "no": 50288,
    "th": 50289, "ur": 50290, "hr": 50291, "bg": 50292, "lt": 50293,
    "la": 50294, "mi": 50295, "ml": 50296, "cy": 50297, "sk": 50298,
    "te": 50299, "fa": 50300, "lv": 50301, "bn": 50302, "sr": 50303,
    "az": 50304, "sl": 50305, "kn": 50306, "et": 50307, "mk": 50308,
    "br": 50309, "eu": 50310, "is": 50311, "hy": 50312, "ne": 50313,
    "mn": 50314, "bs": 50315, "kk": 50316, "sq": 50317, "sw": 50318,
    "gl": 50319, "mr": 50320, "pa": 50321, "si": 50322, "km": 50323,
    "sn": 50324, "yo": 50325, "so": 50326, "af": 50327, "oc": 50328,
    "ka": 50329, "be": 50330, "tg": 50331, "sd": 50332, "gu": 50333,
    "am": 50334, "yi": 50335, "lo": 50336, "uz": 50337, "fo": 50338,
    "ht": 50339, "ps": 50340, "tk": 50341, "nn": 50342, "mt": 50343,
    "sa": 50344, "lb": 50345, "my": 50346, "bo": 50347, "tl": 50348,
    "mg": 50349, "as": 50350, "tt": 50351, "haw": 50352, "ln": 50353,
    "ha": 50354, "ba": 50355, "jw": 50356, "su": 50357,
}
ID_TO_LANG = {v: k for k, v in LANG_TO_ID.items()}


def read_wav_mono16k(path):
    with wave.open(path, "rb") as wav:
        channels, width, rate, frames = (
            wav.getnchannels(), wav.getsampwidth(),
            wav.getframerate(), wav.getnframes())
        raw = wav.readframes(frames)
    if width == 2:
        audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif width == 4:
        audio = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    elif width == 1:
        audio = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128) / 128.0
    else:
        raise ValueError(f"Unsupported WAV sample width {width} bytes")
    if channels > 1:
        audio = audio[: len(audio) // channels * channels].reshape(-1, channels).mean(axis=1)
    if rate != SAMPLE_RATE:
        target = int(round(len(audio) * SAMPLE_RATE / rate))
        audio = np.interp(
            np.linspace(0, len(audio) - 1, target),
            np.arange(len(audio)), audio).astype(np.float32)
    return audio


def mel_filterbank():
    """librosa slaney mel filters (80 x 201), as Whisper's front end."""
    def hz_to_mel(hz):
        f_sp = 200.0 / 3
        mel = hz / f_sp
        min_log_hz, logstep = 1000.0, np.log(6.4) / 27.0
        if hz >= min_log_hz:
            mel = min_log_hz / f_sp + np.log(hz / min_log_hz) / logstep
        return mel

    def mel_to_hz(mel):
        f_sp = 200.0 / 3
        hz = mel * f_sp
        min_log_hz, logstep = 1000.0, np.log(6.4) / 27.0
        min_log_mel = min_log_hz / f_sp
        if mel >= min_log_mel:
            hz = min_log_hz * np.exp(logstep * (mel - min_log_mel))
        return hz

    fft_freqs = np.linspace(0, SAMPLE_RATE / 2, N_FFT // 2 + 1)
    mel_points = np.linspace(hz_to_mel(0), hz_to_mel(SAMPLE_RATE / 2), N_MELS + 2)
    hz_points = np.array([mel_to_hz(m) for m in mel_points])
    filters = np.zeros((N_MELS, len(fft_freqs)), dtype=np.float64)
    for i in range(N_MELS):
        left, center, right = hz_points[i], hz_points[i + 1], hz_points[i + 2]
        filters[i] = np.maximum(0, np.minimum(
            (fft_freqs - left) / max(center - left, 1e-12),
            (right - fft_freqs) / max(right - center, 1e-12)))
        filters[i] *= 2.0 / (right - left)  # slaney area norm
    return filters.astype(np.float32)


MEL_FILTERS = mel_filterbank()


def log_mel(audio):
    """Whisper log-mel for one 30 s window -> float32 [80, 3000]."""
    if len(audio) < WINDOW_SAMPLES:
        audio = np.pad(audio, (0, WINDOW_SAMPLES - len(audio)))
    audio = audio[:WINDOW_SAMPLES]
    padded = np.pad(audio, N_FFT // 2, mode="reflect")
    frames = np.lib.stride_tricks.sliding_window_view(padded, N_FFT)[::HOP]
    window = np.hanning(N_FFT + 1)[:-1].astype(np.float32)  # periodic Hann
    spectrum = np.fft.rfft(frames * window, axis=1)
    power = (np.abs(spectrum) ** 2).T  # [201, frames]
    mel = MEL_FILTERS @ power
    log = np.log10(np.maximum(mel, 1e-10))
    log = np.maximum(log, log.max() - 8.0)
    return ((log + 4.0) / 4.0).astype(np.float32)[:, :3000]


def byte_decoder():
    """GPT-2 byte-level alphabet inverse: token string -> raw bytes."""
    bs = (list(range(ord("!"), ord("~") + 1)) +
          list(range(ord("¡"), ord("¬") + 1)) +
          list(range(ord("®"), ord("ÿ") + 1)))
    cs = bs[:]
    n = 0
    for b in range(256):
        if b not in bs:
            bs.append(b)
            cs.append(256 + n)
            n += 1
    return {chr(c): b for b, c in zip(bs, cs)}


BYTE_DECODER = byte_decoder()


def load_vocab(model_dir):
    with open(f"{model_dir}/tokenizer.json", encoding="utf-8") as fh:
        tokenizer = json.load(fh)
    vocab = {token_id: token
             for token, token_id in tokenizer["model"]["vocab"].items()}
    return vocab


def decode_text(token_ids, vocab):
    raw = bytearray()
    for token_id in token_ids:
        token = vocab.get(token_id, "")
        for char in token:
            byte = BYTE_DECODER.get(char)
            if byte is not None:
                raw.append(byte)
    return raw.decode("utf-8", errors="replace").strip()


def make_session(path, threads):
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.intra_op_num_threads = max(1, threads)
    options.inter_op_num_threads = 1
    # XNNPACK first (Termux ORT ships it), CPU fallback with the
    # provider actually used reported in the result meta.
    available = ort.get_available_providers()
    providers = [p for p in ("XnnpackExecutionProvider", "CPUExecutionProvider")
                 if p in available] or ["CPUExecutionProvider"]
    try:
        session = ort.InferenceSession(path, options, providers=providers)
    except Exception:
        session = ort.InferenceSession(
            path, options, providers=["CPUExecutionProvider"])
    return session


class Whisper:
    def __init__(self, model_dir, threads):
        self.encoder = make_session(
            f"{model_dir}/encoder_model_quantized.onnx", threads)
        self.decoder = make_session(
            f"{model_dir}/decoder_model_merged_quantized.onnx", threads)
        self.vocab = load_vocab(model_dir)
        self.provider = self.decoder.get_providers()[0]
        self.decoder_inputs = [i.name for i in self.decoder.get_inputs()]
        self.present_names = [o.name for o in self.decoder.get_outputs()
                              if o.name.startswith("present.")]

    def encode(self, audio_window):
        features = log_mel(audio_window)[None]
        # Only last_hidden_state: the graph also emits attention maps
        # (6 x [8,1500,1500] floats) we must not materialize.
        return self.encoder.run(
            ["last_hidden_state"], {"input_features": features})[0]

    def decode_step(self, token_ids, encoder_hidden, past):
        feeds = {
            "input_ids": np.array([token_ids], dtype=np.int64),
            "encoder_hidden_states": encoder_hidden,
            "use_cache_branch": np.array([past is not None]),
        }
        for name in self.decoder_inputs:
            if name.startswith("past_key_values."):
                if past is not None:
                    feeds[name] = past[name]
                else:
                    # Empty decoder past; encoder past is filled by the
                    # graph on the no-cache branch. Shapes come from
                    # the graph: [1, heads, 0|enc_len, head_dim].
                    layer = name.split(".")[1]
                    kind = name.rsplit(".", 2)[-2]
                    heads = 8
                    head_dim = encoder_hidden.shape[-1] // heads
                    length = 0 if kind == "decoder" else encoder_hidden.shape[1]
                    feeds[name] = np.zeros(
                        (1, heads, length, head_dim), dtype=np.float32)
                    _ = layer
        outputs = self.decoder.run(
            ["logits"] + self.present_names, feeds)
        new_past = {
            name.replace("present.", "past_key_values."): value
            for name, value in zip(self.present_names, outputs[1:])
        }
        if past is not None:
            # Merged-graph contract: present.*.encoder.* is only real
            # on the no-cache branch; on cache steps it comes back as
            # a dummy (0,heads,1,dim) tensor. Keep the encoder KV
            # from the first step, update only the decoder KV.
            for name, value in past.items():
                if ".encoder." in name:
                    new_past[name] = value
        return outputs[0][0, -1], new_past

    def detect_language(self, encoder_hidden):
        logits, _ = self.decode_step([SOT], encoder_hidden, None)
        lang_ids = np.array(sorted(LANG_TO_ID.values()))
        best = lang_ids[np.argmax(logits[lang_ids])]
        return ID_TO_LANG[int(best)]

    def transcribe_window(self, encoder_hidden, language):
        """Greedy decode one window; returns (segments, tokens)."""
        prompt = [SOT, LANG_TO_ID[language], TRANSCRIBE]
        logits, past = self.decode_step(prompt, encoder_hidden, None)
        generated = []
        for step in range(MAX_TOKENS_PER_WINDOW):
            masked = logits.copy()
            masked[SUPPRESS_TOKENS] = -np.inf
            if step == 0:
                masked[BEGIN_SUPPRESS] = -np.inf
                # First timestamp at most 1.0 s into the window.
                masked[TIMESTAMP_BEGIN + 51:] = -np.inf
            last = generated[-1] if generated else None
            prev = generated[-2] if len(generated) > 1 else None
            if last is not None and last >= TIMESTAMP_BEGIN:
                if prev is None or prev >= TIMESTAMP_BEGIN:
                    # Segment start (<|t|> text) or boundary pair
                    # (<|t1|><|t1|> text): next must be text.
                    masked[TIMESTAMP_BEGIN:] = -np.inf  # force text
                    masked[EOT] = -np.inf
                else:
                    masked[:TIMESTAMP_BEGIN] = -np.inf  # force ts/EOT
                    masked[EOT] = logits[EOT]
                masked[TIMESTAMP_BEGIN:last] = -np.inf  # non-decreasing
            else:
                # Whisper rule: if timestamp probability mass beats
                # the best text token, force a timestamp.
                probs = np.exp(masked - masked.max())
                probs /= probs.sum()
                if probs[TIMESTAMP_BEGIN:].sum() > probs[:TIMESTAMP_BEGIN].max():
                    masked[:TIMESTAMP_BEGIN] = -np.inf
                    masked[EOT] = logits[EOT]
            token = int(np.argmax(masked))
            if token == EOT:
                break
            generated.append(token)
            logits, past = self.decode_step([token], encoder_hidden, past)
        return generated


def segments_from_tokens(tokens, vocab, offset_sec):
    """Timestamp-token stream -> [{startSec,endSec,text}]."""
    segments = []
    start = None
    text_ids = []
    for token in tokens:
        if token >= TIMESTAMP_BEGIN:
            stamp = offset_sec + (token - TIMESTAMP_BEGIN) * 0.02
            if start is None:
                start = stamp
            else:
                text = decode_text(text_ids, vocab)
                if text:
                    segments.append({"startSec": round(start, 2),
                                     "endSec": round(stamp, 2),
                                     "text": text})
                start = stamp
                text_ids = []
        else:
            text_ids.append(token)
    if start is not None and text_ids:
        text = decode_text(text_ids, vocab)
        if text:
            segments.append({"startSec": round(start, 2),
                             "endSec": round(start + 2.0, 2),
                             "text": text})
    return segments


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--input", required=True)
    parser.add_argument("--language", default="auto")
    parser.add_argument("--threads", type=int, default=4)
    args = parser.parse_args()

    started = time.time()
    audio = read_wav_mono16k(args.input)
    duration_sec = len(audio) / SAMPLE_RATE
    whisper = Whisper(args.model_dir, args.threads)
    language = args.language if args.language in LANG_TO_ID else None

    windows = max(1, int(np.ceil(len(audio) / WINDOW_SAMPLES)))
    segments = []
    for index in range(windows):
        window = audio[index * WINDOW_SAMPLES:(index + 1) * WINDOW_SAMPLES]
        if len(window) < SAMPLE_RATE // 2 and index > 0:
            break  # trailing sliver: nothing to transcribe
        print("progress " + json.dumps({
            "stage": "transcribing", "window": index + 1,
            "windows": windows,
            "percent": round(100 * index / windows)}), flush=True)
        encoder_hidden = whisper.encode(window)
        if language is None:
            language = whisper.detect_language(encoder_hidden)
        tokens = whisper.transcribe_window(encoder_hidden, language)
        segments.extend(segments_from_tokens(
            tokens, whisper.vocab, index * 30.0))
    print("result " + json.dumps({
        "segments": segments,
        "language": language or "en",
        "durationSec": round(duration_sec, 2),
        "provider": whisper.provider,
        "totalMs": round((time.time() - started) * 1000),
    }), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as err:  # surface one honest line to the server
        print(f"error {err}", file=sys.stderr, flush=True)
        raise
