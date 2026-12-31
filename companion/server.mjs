#!/usr/bin/env node
/**
 * out-of-pitch companion — the ONLY YouTube-dependent piece.
 *
 * Why it exists: a browser PWA cannot talk to YouTube directly (CORS,
 * forbidden headers, signature deciphering, PO tokens). Grayjay solves this
 * with its YouTube plugin (AGPL-3.0 JS, plugins.grayjay.app) running in a
 * native host. This companion is that host's stand-in on your machine:
 *
 *   v1 (this file): yt-dlp searches YouTube and lists/downloads audio
 *                   formats behind the same API
 *                   the Grayjay-plugin host will expose.
 *   v2 (planned):   fetch YoutubeScript.js at runtime (never vendor AGPL
 *                   code) and run it with bridge/http/domParser shims.
 *                   See docs/research/grayjay-youtube-source.md.
 *
 * Binds localhost only. The download proxy only fetches googlevideo /
 * youtube hosts, so it is not an open proxy.
 *
 * Usage: npm run companion   (PORT env to override 8787)
 * Requires: yt-dlp on PATH for v1 format listing.
 */
import { createServer } from "node:http";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { constants } from "node:fs";
import { freemem, homedir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PORT = Number(process.env.PORT || 8787);
const GRAYJAY_YT_CONFIG = "https://plugins.grayjay.app/Youtube/YoutubeConfig.json";

// Only the published PWA, the APK (https://localhost) and local dev servers
// may drive the companion. No Origin = not a cross-site fetch (curl, tests).
const ALLOWED_ORIGIN = /^(https:\/\/jon44ai-svg\.github\.io|https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1)(:\d+)?$/; // blocks DNS rebinding

export function isAllowedRequest({ origin, host }) {
  return LOCAL_HOST.test(host || "") && (origin === undefined || ALLOWED_ORIGIN.test(origin));
}

/** A YouTube URL, normalised; anything else (options, files, LAN hosts) is null. */
export function youtubeUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = /^(([\w-]+\.)?youtube\.com|youtu\.be)$/.test(url.hostname);
  return host && /^https?:$/.test(url.protocol) ? url.href : null;
}

function cors(res) {
  const origin = res.req.headers.origin;
  if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  // POST included: /separate sends audio/wav, which preflights (bug #7).
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  // HTTPS PWA (GitHub Pages) -> http://localhost needs Private Network Access.
  res.setHeader("Access-Control-Allow-Private-Network", "true");
}

function json(res, status, body) {
  cors(res);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function runYtDlp(args) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync("yt-dlp", args, { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 }));
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new Error("yt-dlp not found on PATH. Install it (pipx install yt-dlp / pkg install yt-dlp) or wait for the Grayjay-plugin host (v2).");
    }
    throw new Error(`yt-dlp failed: ${String(err.stderr || err.message).slice(0, 400)}`);
  }
  return JSON.parse(stdout);
}

/** Normalize yt-dlp flat-playlist search entries to the PWA's result shape. */
export function normalizeSearchEntries(entries) {
  return (entries || [])
    .filter((e) => e && e.id && e.title)
    .map((e) => {
      const thumbs = Array.isArray(e.thumbnails) ? e.thumbnails.filter((t) => t && t.url) : [];
      // Prefer a mid-size thumb (~320px) for the result list; fall back to any.
      const thumb = thumbs.find((t) => (t.width || 0) >= 300 && (t.width || 0) <= 480) || thumbs[thumbs.length - 1];
      return {
        id: String(e.id),
        title: String(e.title),
        url: e.webpage_url || e.url || `https://www.youtube.com/watch?v=${e.id}`,
        durationSec: typeof e.duration === "number" ? e.duration : 0,
        channel: e.channel || e.uploader || "",
        viewCount: typeof e.view_count === "number" ? e.view_count : undefined,
        thumbnailUrl: e.thumbnail || thumb?.url || undefined,
      };
    });
}

async function youtubeSearch(query, limit) {
  const info = await runYtDlp([
    "-J", "--flat-playlist", "--no-warnings",
    `ytsearch${limit}:${query}`,
  ]);
  return { query, results: normalizeSearchEntries(info.entries) };
}

async function youtubeFormats(videoUrl) {
  const info = await runYtDlp(["-J", "--no-playlist", "--no-warnings", "--", videoUrl]);
  const formats = (info.formats || [])
    .filter((f) => f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none") && f.url)
    .map((f) => ({
      id: String(f.format_id),
      container: f.ext || "",
      codec: f.acodec || "",
      bitrateKbps: Math.round(f.abr || f.tbr || 0),
      // yt-dlp reports asr; Grayjay's plugin drops it (infer Opus 48k / AAC 44.1k).
      sampleRateHz: f.asr || (String(f.acodec).includes("opus") ? 48000 : 44100),
      sizeBytes: f.filesize || f.filesize_approx || 0,
      url: f.url,
      language: f.language || undefined,
      original: f.language ? f.language === info.language : undefined,
    }))
    .sort((a, b) => b.bitrateKbps - a.bitrateKbps);
  return { title: info.title || "YouTube audio", durationSec: info.duration || 0, formats };
}

const ALLOWED_DOWNLOAD_HOSTS = /(^|\.)googlevideo\.com$|(^|\.)youtube\.com$|(^|\.)ytimg\.com$/;

async function proxyDownload(req, res, targetUrl) {
  const target = new URL(targetUrl);
  if (!ALLOWED_DOWNLOAD_HOSTS.test(target.hostname)) {
    return json(res, 403, { error: `Refusing to proxy non-YouTube host: ${target.hostname}` });
  }
  const headers = { "User-Agent": "Mozilla/5.0" };
  if (req.headers.range) headers.Range = req.headers.range;
  const upstream = await fetch(target, { headers });
  cors(res);
  res.writeHead(upstream.status, {
    "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
    ...(upstream.headers.get("content-length")
      ? { "Content-Length": upstream.headers.get("content-length") }
      : {}),
  });
  if (!upstream.body) return res.end();
  for await (const chunk of upstream.body) res.write(chunk);
  res.end();
}

/**
 * Stream the chosen format through yt-dlp itself. A plain fetch() proxy of
 * the googlevideo URL gets throttled to ~playback speed by YouTube
 * (observed ~15-50 KiB/s on Jon's phone); yt-dlp's --http-chunk-size
 * downloads in 1 MiB range chunks, which resets the throttle each chunk.
 */
function streamYtDlpDownload(res, videoUrl, formatId) {
  cors(res);
  res.writeHead(200, { "Content-Type": "application/octet-stream" });
  const child = spawn("yt-dlp", [
    "--no-playlist", "--no-warnings", "--no-progress",
    "--http-chunk-size", "1M",
    "-f", formatId, "-o", "-", "--", videoUrl,
  ]);
  child.stdout.pipe(res);
  child.stderr.on("data", (d) => console.error("yt-dlp:", String(d).slice(0, 300)));
  child.on("error", () => res.destroy());
  res.on("close", () => child.kill());
}

/**
 * Speed bundle (v0.7.20): cap native thread pools at 4. Jon's Dimensity
 * 7050 is 2x Cortex-A78 + 6x A55; torch/ORT defaulting to 8 threads drags
 * the A55s into every op (measured torch.get_num_threads()=8). 4 is the
 * sweet spot; Spleeter max heaviness uses 6 in its own script.
 */
export const COMPANION_THREADS = 4;
export function companionThreadEnv(env = process.env) {
  const threads = String(COMPANION_THREADS);
  return {
    ...env,
    OMP_NUM_THREADS: threads,
    MKL_NUM_THREADS: threads,
    OPENBLAS_NUM_THREADS: threads,
    NUMEXPR_NUM_THREADS: threads,
    VECLIB_MAXIMUM_THREADS: threads,
  };
}

async function run(cmd, args, options = {}) {
  return execFileAsync(cmd, args, {
    maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000,
    env: companionThreadEnv(), ...options,
  });
}

async function which(cmd) {
  try { await run("sh", ["-c", `command -v ${cmd}`]); return cmd; } catch { return null; }
}

/**
 * Bug #7 ("Android unsupported"): separation used to check only PATH for
 * audio-separator and then claim Android could not run it. In reality
 * Jon's Termux has python-torch/python-onnxruntime packages and
 * audio-separator in ~/oop-venv (off PATH), and SCNet is not an
 * audio-separator model anyway -- it runs natively here via
 * scnet_separate.py (onnxruntime + numpy, no torch).
 */
export const SCNET_MODELS = {
  "scnet.int8.onnx": {
    url: "https://huggingface.co/audiojs/scnet/resolve/main/scnet.int8.onnx",
    sha256: "98228931494151762a1c4ab1ec7899a894b1f81fd4a509921a9d2f9bacc50845",
  },
  "scnet-large.int8.onnx": {
    url: "https://huggingface.co/audiojs/scnet-large/resolve/main/scnet-large.int8.onnx",
    sha256: "b2dc586a1e0e6c0afe4915e9057ea29111397b7bbf589edc3d85de91de79cd72",
  },
};
export const isScnetModelFile = (name) => Object.hasOwn(SCNET_MODELS, name ?? "");

/**
 * Speed bundle (v0.7.20): Spleeter runs natively in the companion via
 * spleeter_separate.py (onnxruntime XNNPACK/CPU + numpy, no torch).
 * Before this, Spleeter had no companion route: the PWA sent
 * vocals.fp16.onnx, got 501, and fell back to 1-thread WASM (~10 min
 * per song on Jon's phone). The PWA now sends the catalog model id --
 * the bare filename is ambiguous (2-stem and 4-stem vocals differ).
 * Files download on first run into models/<model-id>/ (the same stem
 * filename exists in both models with different bytes).
 */
export const SPLEETER_MODELS = {
  "spleeter-2stems-fp16": {
    stems: ["vocals", "accompaniment"],
    files: [
      { name: "vocals.fp16.onnx", sizeBytes: 19681017,
        url: "https://huggingface.co/csukuangfj/sherpa-onnx-spleeter-2stems-fp16/resolve/main/vocals.fp16.onnx",
        sha256: "24cef84aedcd1fe87c0b743ef3370ad34dc1fabf6c9014d6128a75a538c7b668" },
      { name: "accompaniment.fp16.onnx", sizeBytes: 19681024,
        url: "https://huggingface.co/csukuangfj/sherpa-onnx-spleeter-2stems-fp16/resolve/main/accompaniment.fp16.onnx",
        sha256: "d14cea55793cc531a5875f5f4da08207d1c5ab9292e8e0099a104eecb014fcc0" },
    ],
  },
  "spleeter-4stems-fp16": {
    stems: ["vocals", "drums", "bass", "other"],
    // Per-file exact bytes/sha256 unverified in the catalog; size is
    // checked only when known, sha only when pinned (2-stem above).
    files: ["vocals", "drums", "bass", "other"].map((stem) => ({
      name: `${stem}.fp16.onnx`,
      url: `https://huggingface.co/Best-Practice/spleeter-4stems-onnx/resolve/main/${stem}.fp16.onnx`,
    })),
  },
};
export const isSpleeterModelId = (name) => Object.hasOwn(SPLEETER_MODELS, name ?? "");

/**
 * MDX variants run natively via mdx_separate.py (onnxruntime
 * XNNPACK/CPU + numpy, no torch): Voc_FT_4x (v0.7.21, dims unknown to
 * audio-separator) plus Inst HQ 3 / Kim Vocal 2 / KARA 2 (roadmap #8,
 * v0.7.23 -- native route avoids the torch/audio-separator stack and
 * gives honest lead/backing stem names). PWA sends the catalog id.
 * File downloads on first run into models/<model-id>/, sha256-pinned
 * (verified 2026-12-24 against the HF file + real-graph smoke).
 */
export const MDX_NATIVE_MODELS = {
  "voc-ft-4x": {
    stems: ["vocals", "accompaniment"],
    primaryStem: "vocals", residualStem: "accompaniment",
    nFft: 7680, dimF: 2048, dimT: 512, compensate: 1.021,
    file: { name: "Voc_FT_4x_fp16.onnx", sizeBytes: 9078969,
      url: "https://huggingface.co/KTibow/Voc_FT_4x/resolve/main/model_fp16.onnx",
      sha256: "1c6f3f90847d57fb036fe396c13f83610292bbc9ea365e79e6582772e0aea6c1" },
  },
  // Roadmap #8 (v0.7.23): UVR MDX variants, verified 2026-12-24
  // (download size/sha256 + real-graph smoke on VM). Download-on-demand
  // onto the user's own companion; never bundled/hosted. Kim Vocal 2
  // and KARA 2 have no per-file license stated (UVR zoo, credit UVR).
  "uvr-mdx-net-inst-hq-3": {
    stems: ["vocals", "accompaniment"],
    primaryStem: "accompaniment", residualStem: "vocals",
    nFft: 6144, dimF: 3072, dimT: 256, compensate: 1.022,
    file: { name: "UVR-MDX-NET-Inst_HQ_3.onnx", sizeBytes: 66759214,
      url: "https://huggingface.co/nomadkaraoke/public_uvr_models/resolve/main/UVR-MDX-NET-Inst_HQ_3.onnx",
      sha256: "317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc" },
  },
  "kim-vocal-2": {
    stems: ["vocals", "accompaniment"],
    primaryStem: "vocals", residualStem: "accompaniment",
    nFft: 7680, dimF: 3072, dimT: 256, compensate: 1.009,
    file: { name: "Kim_Vocal_2.onnx", sizeBytes: 66759214,
      url: "https://huggingface.co/nomadkaraoke/public_uvr_models/resolve/main/Kim_Vocal_2.onnx",
      sha256: "ce74ef3b6a6024ce44211a07be9cf8bc6d87728cc852a68ab34eb8e58cde9c8b" },
  },
  "uvr-mdxnet-kara-2": {
    stems: ["lead-vocals", "backing-vocals"],
    primaryStem: "backing-vocals", residualStem: "lead-vocals",
    nFft: 5120, dimF: 2048, dimT: 256, compensate: 1.065,
    file: { name: "UVR_MDXNET_KARA_2.onnx", sizeBytes: 52786726,
      url: "https://huggingface.co/nomadkaraoke/public_uvr_models/resolve/main/UVR_MDXNET_KARA_2.onnx",
      sha256: "bf32e15105a09c0f7dddd2b67346146334d6f3ecb399ed7638eba2ab07cbf5f4" },
  },
};
export const isMdxNativeModelId = (name) => Object.hasOwn(MDX_NATIVE_MODELS, name ?? "");

/**
 * Whisper lyrics transcription (v0.7.35): ONNX Whisper via
 * whisper_transcribe.py (onnxruntime+numpy, same stack as SCNet).
 * faster-whisper cannot run in Termux (CTranslate2 publishes no
 * Android wheels) and whisper.cpp has no Termux package yet, so the
 * quantized Xenova conversions are the clean route. OpenAI Whisper
 * weights are MIT; the conversion repos are apache-2.0. Files
 * download on first use into models/<model-id>/, sha256-pinned
 * (verified 2026-12-24; tokenizer.json sha computed locally, the HF
 * API lists no LFS sha for it). Multilingual: Hebrew + English.
 * base = better lyrics (~77 MB), tiny = faster/rougher (~41 MB).
 */
const WHISPER_TOKENIZER = {
  name: "tokenizer.json", sizeBytes: 2480466,
  sha256: "27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566",
};
export const WHISPER_MODELS = {
  "whisper-base": {
    label: "Whisper base (multilingual)",
    downloadNote: "~77 MB downloads on the companion on first transcription",
    files: [
      { name: "encoder_model_quantized.onnx", sizeBytes: 23200850,
        url: "https://huggingface.co/Xenova/whisper-base/resolve/main/onnx/encoder_model_quantized.onnx",
        sha256: "3e345e977b55620a37c0c2b2af0644e019afdfad562dcf71eb929bb7274285f9" },
      { name: "decoder_model_merged_quantized.onnx", sizeBytes: 53707539,
        url: "https://huggingface.co/Xenova/whisper-base/resolve/main/onnx/decoder_model_merged_quantized.onnx",
        sha256: "a6beb6baabb66f00b6a686d828c95ffca6146d51900cbad0266cad38f64cf861" },
      { ...WHISPER_TOKENIZER,
        url: "https://huggingface.co/Xenova/whisper-base/resolve/main/tokenizer.json" },
    ],
  },
  "whisper-tiny": {
    label: "Whisper tiny (multilingual, faster, rougher)",
    downloadNote: "~41 MB downloads on the companion on first transcription",
    files: [
      { name: "encoder_model_quantized.onnx", sizeBytes: 10124910,
        url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/onnx/encoder_model_quantized.onnx",
        sha256: "fd9d995b9dcb0520f0dbf6cf68651af639fc385f594d9d876e69ca2802dc438e" },
      { name: "decoder_model_merged_quantized.onnx", sizeBytes: 30727765,
        url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/onnx/decoder_model_merged_quantized.onnx",
        sha256: "6c0c125986b007d2e3734bec84c18bda0152071b90b87fadac6d7764499927a0" },
      { ...WHISPER_TOKENIZER,
        url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/tokenizer.json" },
    ],
  },
};
export const isWhisperModelId = (name) => Object.hasOwn(WHISPER_MODELS, name ?? "");
/** Languages the PWA may request; anything else becomes auto-detect. */
export const WHISPER_LANGUAGES = ["auto", "en", "he"];
export const normalizeWhisperLanguage = (lang) =>
  WHISPER_LANGUAGES.includes(lang) ? lang : "auto";
/** Spleeter companion threads by heaviness (eco 2 / balanced 4 / max 6). */
export const SPLEETER_THREADS = { eco: 2, balanced: 4, max: 6 };
export const spleeterThreads = (heaviness) => SPLEETER_THREADS[heaviness] ?? SPLEETER_THREADS.balanced;

/**
 * Roadmap #3a (quality tier): audio-separator models the companion will
 * run, by exact filename. This replaces the old free-form `model` param,
 * which let any filename trigger an arbitrary model download. Weights are
 * downloaded by audio-separator itself onto the user's own companion on
 * first run -- never bundled with or hosted by out-of-pitch (HTDemucs
 * weights are scientific-use-only; the PWA keeps that label visible).
 * `quality: true` entries are reported by /capabilities so the PWA can
 * warn about the first-run download before Separate is tapped.
 */
export const AUDIO_SEPARATOR_MODELS = {
  "htdemucs.yaml": {
    arch: "demucs",
    quality: true,
    stems: ["drums", "bass", "other", "vocals"],
    downloadNote: "~80 MB checkpoint downloads on the companion on first run",
    heavinessArgs: {
      eco: ["--demucs_shifts", "1", "--demucs_overlap", "0.25"],
      balanced: ["--demucs_shifts", "2", "--demucs_overlap", "0.25"],
      max: ["--demucs_shifts", "4", "--demucs_overlap", "0.25"],
    },
  },
  // Roadmap #3b: Mel-Band RoFormer Kim (Kimberley Jensen vocals model,
  // MIT; audio-separator MDXC, vocals SDR 12.6). Verified 2026-12-24:
  // filename in audio-separator's model list; ckpt 913,106,900 B
  // (MelBandRoformer.ckpt, sha256 87201f4d...). The unwa FT variant
  // (mel_band_roformer_kim_ft_unwa.ckpt, SDR 12.4) has no clear license,
  // so the original MIT Kim checkpoint is the one allowlisted. Weights
  // download onto the user's companion on first run, never bundled.
  // --mdxc_overlap is a window count 2-50 (default 8); eco 2 keeps a
  // phone run at est. 10-15 min instead of ~4x that at overlap 8.
  "vocals_mel_band_roformer.ckpt": {
    arch: "mdxc",
    quality: true,
    stems: ["vocals", "accompaniment"],
    stemAliases: { other: "accompaniment" },
    downloadNote: "~913 MB checkpoint downloads on the companion on first run; " +
      "separation est. 10-15 min on eco on the phone — plug in",
    heavinessArgs: {
      eco: ["--mdxc_overlap", "2"],
      balanced: ["--mdxc_overlap", "4"],
      max: ["--mdxc_overlap", "8"],
    },
  },
  // Roadmap #17 cleanup (v0.7.27): FoxJoy VR-architecture models via
  // audio-separator. Verified 2026-12-24: exact filenames + sha256 in
  // audio-separator model-checksums.json (DeNoise-Lite 0023492f...,
  // DeEcho-DeReverb e644028e..., De-Echo-Aggressive 1bd1d79d...);
  // sizes are HF rounded MB (exact bytes unverified). No per-file
  // license stated (UVR zoo): download-on-demand onto the user's own
  // companion, credit FoxJoy/UVR, never bundled/hosted. VR aggression:
  // heaviness maps eco gentler -> max stronger. DeNoise stem labels
  // are unverified upstream, so aliases cover the plausible names and
  // unknown labels pass through honestly instead of being renamed.
  "UVR-DeNoise-Lite.pth": {
    arch: "vr",
    quality: true,
    stems: ["denoised", "noise"],
    stemAliases: {
      "no noise": "denoised", clean: "denoised", denoised: "denoised",
      noise: "noise",
    },
    downloadNote: "~18 MB checkpoint downloads on the companion on first run",
    heavinessArgs: {
      eco: ["--vr_aggression", "2"],
      balanced: ["--vr_aggression", "4"],
      max: ["--vr_aggression", "6"],
    },
  },
  "UVR-DeEcho-DeReverb.pth": {
    arch: "vr",
    quality: true,
    stems: ["no-reverb", "reverb"],
    stemAliases: {
      "no reverb": "no-reverb", "vocals (no reverb)": "no-reverb",
      reverb: "reverb", "vocals (reverb)": "reverb",
    },
    downloadNote: "~224 MB checkpoint downloads on the companion on first run",
    heavinessArgs: {
      eco: ["--vr_aggression", "3"],
      balanced: ["--vr_aggression", "4"],
      max: ["--vr_aggression", "5"],
    },
  },
  "UVR-De-Echo-Aggressive.pth": {
    arch: "vr",
    quality: true,
    stems: ["no-echo", "echo"],
    stemAliases: { "no echo": "no-echo", echo: "echo" },
    downloadNote: "~127 MB checkpoint downloads on the companion on first run",
    heavinessArgs: {
      eco: ["--vr_aggression", "3"],
      balanced: ["--vr_aggression", "5"],
      max: ["--vr_aggression", "8"],
    },
  },
  // Browser MDX models also run natively here when compute mode is
  // companion (pre-#3a behaviour, now allowlisted instead of free-form).
  "UVR-MDX-NET-Voc_FT.onnx": {
    arch: "mdx",
    stems: ["vocals", "accompaniment"],
    heavinessArgs: { eco: [], balanced: [], max: [] },
  },
  "UVR-MDX-NET-Inst_HQ_3.onnx": {
    arch: "mdx",
    stems: ["vocals", "accompaniment"],
    heavinessArgs: { eco: [], balanced: [], max: [] },
  },
};
export const isAudioSeparatorModelFile = (name) =>
  Object.hasOwn(AUDIO_SEPARATOR_MODELS, name ?? "");

/** audio-separator CLI args for an allowlisted model (pure; unit-tested). */
export function audioSeparatorArgs(modelFile, heaviness, modelDir, outputDir, inputPath) {
  const spec = AUDIO_SEPARATOR_MODELS[modelFile];
  if (!spec) throw new Error(`Model not allowlisted on the companion: ${modelFile}`);
  return [
    "--model_filename", modelFile,
    "--model_file_dir", modelDir,
    "--output_dir", outputDir,
    "--output_format", "WAV",
    ...(spec.heavinessArgs[heaviness] ?? spec.heavinessArgs.eco),
    inputPath,
  ];
}

/**
 * audio-separator names stems "(Vocals)", "(Instrumental)", "(Other)"...
 * Normalize to the PWA's stem names: Instrumental is the accompaniment;
 * a 2-stem model's "other" is also the accompaniment (Mel-Band Kim,
 * roadmap #3b) -- pass that model's aliases to get the mapping.
 */
export function normalizeStemName(raw, aliases = {}) {
  const name = String(raw ?? "").trim().toLowerCase();
  if (aliases[name]) return aliases[name];
  if (name === "instrumental") return "accompaniment";
  return name;
}

/** Stem name from an audio-separator output filename, or null. */
export function stemNameFromFile(fileName, aliases = {}) {
  const match = String(fileName).match(/\(([^)]+)\)[^()]*\.wav$/i);
  return match ? normalizeStemName(match[1], aliases) : null;
}

/** Where companion-side model weights live (Termux-safe, never /tmp). */
export function companionModelDir(env = process.env, home = homedir()) {
  return env.OOP_MODEL_DIR ||
    join(env.OOP_CACHE_DIR || join(home, ".cache", "out-of-pitch-companion"), "models");
}

/**
 * Quality-tier models + whether their weights are already on this
 * companion. HTDemucs counts as downloaded when either the yaml or its
 * .th checkpoint is present (audio-separator fetches both).
 */
export async function qualityModelsStatus(modelDir = companionModelDir()) {
  const { readdir } = await import("node:fs/promises");
  let present = [];
  try { present = await readdir(modelDir); } catch { /* nothing downloaded yet */ }
  return Object.entries(AUDIO_SEPARATOR_MODELS)
    .filter(([, spec]) => spec.quality)
    .map(([file, spec]) => ({
      file,
      // yaml alone is not enough: it lands before the ~80 MB checkpoint.
      downloaded: present.includes(file) &&
        (spec.arch !== "demucs" || present.some((name) => name.endsWith(".th"))),
      downloadNote: spec.downloadNote ?? null,
    }));
}

/**
 * Roadmap #3b: companion job API for long audio-separator runs
 * (HTDemucs, Mel-Band Kim). A 10-15 min Mel-Band run cannot be one
 * synchronous HTTP request: no progress, no cancel, and a dropped
 * connection loses everything. Jobs run one heavy separation at a
 * time (queue honesty: position is reported, never parallel torch
 * runs fighting over 4 threads), progress is parsed from the child's
 * tqdm output when present and is otherwise stage + elapsed only --
 * percent/ETA are null rather than invented. Finished jobs (stems
 * included) expire after JOB_TTL_MS. The synchronous /separate route
 * stays for fast native models and old PWAs.
 */
export const JOB_TTL_MS = 30 * 60_000;
const JOB_TIMEOUT_MS = 90 * 60_000;

/** Parse one child output line into {percent, stage} hints (pure). */
export function parseChildProgress(line) {
  const text = String(line ?? "");
  // tqdm: " 45%|████▌     | 9/20 [01:23<01:40,  9.2s/it]"
  const tqdm = text.match(/(\d{1,3})%\|/);
  if (tqdm) {
    return { percent: Math.min(100, Number(tqdm[1])),
      stage: /download/i.test(text) ? "downloading-model" : "separating" };
  }
  if (/download/i.test(text)) return { percent: null, stage: "downloading-model" };
  if (/separat|processing|loading model/i.test(text)) {
    return { percent: null, stage: /loading model/i.test(text) ? "loading-model" : "separating" };
  }
  return null;
}

/** Honest ETA: only from a real percent + elapsed, else null. */
export function jobEtaSec(percent, elapsedSec) {
  if (!percent || percent <= 0 || percent >= 100 || !(elapsedSec > 0)) return null;
  return Math.round(elapsedSec * (100 - percent) / percent);
}

/**
 * Run one allowlisted audio-separator model via spawn (not execFile)
 * so progress streams and cancel can kill the child. Thread-cap env
 * preserved. onProgress({stage, percent}); registerChild(child) lets
 * the job manager cancel. Returns {stems:[{name,wavBase64}]}.
 */
async function runAudioSeparator(model, wavBuffer, heaviness, opts = {}) {
  const sep = await findAudioSeparator();
  if (!sep) { const err = new Error(AUDIO_SEPARATOR_HINT); err.status = 501; throw err; }
  const spec = AUDIO_SEPARATOR_MODELS[model];
  const dir = await makeWorkDir();
  try {
    const { readdir } = await import("node:fs/promises");
    await writeFile(join(dir, "input.wav"), wavBuffer);
    // audio-separator defaults model dir to /tmp (absent in Termux).
    const modelDir = companionModelDir();
    await mkdir(modelDir, { recursive: true });
    const downloaded = (await qualityModelsStatus(modelDir))
      .find((q) => q.file === model)?.downloaded;
    opts.onProgress?.({ stage: downloaded === false ? "downloading-model" : "loading-model",
      percent: null });
    await new Promise((resolve, reject) => {
      const child = spawn(sep,
        audioSeparatorArgs(model, heaviness, modelDir, dir, join(dir, "input.wav")),
        { env: companionThreadEnv() });
      opts.registerChild?.(child);
      let tail = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? JOB_TIMEOUT_MS);
      const onData = (chunk) => {
        const text = String(chunk);
        tail = (tail + text).slice(-2000);
        for (const line of text.split(/[\r\n]+/)) {
          const hint = parseChildProgress(line);
          if (hint) opts.onProgress?.(hint);
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("error", (err) => { clearTimeout(timer); reject(err); });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else if (signal) {
          const err = new Error(`audio-separator stopped (${signal})`);
          err.cancelled = true;
          reject(err);
        } else reject(new Error(
          `audio-separator failed for ${model}: ${tail.slice(-600)}`));
      });
    });
    opts.onProgress?.({ stage: "collecting-stems", percent: 100 });
    const files = (await readdir(dir)).filter((f) => f.endsWith(".wav") && f !== "input.wav");
    const stems = [];
    for (const f of files) {
      const name = stemNameFromFile(f, spec.stemAliases ?? {});
      if (name) stems.push({ name, wavBase64: (await readFile(join(dir, f))).toString("base64") });
    }
    stems.sort((a, b) =>
      (spec.stems.indexOf(a.name) + 1 || 99) - (spec.stems.indexOf(b.name) + 1 || 99));
    if (!stems.length) throw new Error("Companion separation produced no stems.");
    return { stems };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const jobs = new Map();
const jobQueue = [];
let runningJobId = null;

function sweepJobs(now = Date.now()) {
  for (const [id, job] of jobs) {
    if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) jobs.delete(id);
  }
}

export function jobStatus(job, now = Date.now()) {
  const elapsedSec = job.startedAt
    ? Math.round(((job.finishedAt ?? now) - job.startedAt) / 1000) : 0;
  return {
    id: job.id, type: job.type ?? "separate",
    model: job.model, heaviness: job.heaviness,
    language: job.language ?? null,
    status: job.status, stage: job.stage, percent: job.percent,
    elapsedSec, etaSec: job.status === "running" ? jobEtaSec(job.percent, elapsedSec) : null,
    queuePosition: job.status === "queued" ? jobQueue.indexOf(job.id) + 1 : 0,
    warning: job.warning ?? null,
    error: job.error ?? null,
  };
}

async function pumpJobs() {
  if (runningJobId || !jobQueue.length) return;
  const id = jobQueue.shift();
  const job = jobs.get(id);
  if (!job || job.status !== "queued") return pumpJobs();
  runningJobId = id;
  job.status = "running";
  job.startedAt = Date.now();
  try {
    const opts = {
      onProgress: ({ stage, percent }) => {
        if (stage) job.stage = stage;
        if (percent !== null && percent !== undefined) job.percent = percent;
      },
      registerChild: (child) => { job.child = child; },
    };
    job.result = job.type === "transcribe"
      ? await runTranscription(job.model, job.wav, job.language, opts)
      : { stems: (await runAudioSeparator(
          job.model, job.wav, job.heaviness, opts)).stems };
    if (job.status === "cancelled") return;
    job.status = "done";
    job.stage = "done";
    job.percent = 100;
  } catch (err) {
    if (job.status !== "cancelled") {
      job.status = err.cancelled ? "cancelled" : "error";
      job.error = String(err.message || err);
    }
  } finally {
    job.finishedAt = Date.now();
    job.wav = null; // free the upload; stems stay until TTL
    job.child = null;
    runningJobId = null;
    setTimeout(() => sweepJobs(), JOB_TTL_MS + 1000).unref?.();
    void pumpJobs();
  }
}

/**
 * Create a queued job: type "separate" (allowlisted audio-separator
 * model) or "transcribe" (allowlisted Whisper model + language).
 * One heavy job at a time either way -- they share the same cores.
 */
export function createJob(model, heaviness, wavBuffer, opts = {}) {
  sweepJobs();
  const job = {
    id: randomUUID(), model, heaviness, wav: wavBuffer,
    type: opts.type === "transcribe" ? "transcribe" : "separate",
    language: opts.type === "transcribe"
      ? normalizeWhisperLanguage(opts.language) : null,
    status: "queued", stage: "queued", percent: null,
    createdAt: Date.now(), startedAt: null, finishedAt: null,
    error: null, result: null, child: null,
    // RAM guard: Mel-Band fp32 weights alone are ~913 MB; torch +
    // activations need several GB. Warn, never block (Jon's 12 GB
    // phone is fine; a 4 GB companion would OOM mid-run).
    warning: model === "vocals_mel_band_roformer.ckpt" && totalmem() < 6 * 1024 ** 3
      ? `This companion reports ${(totalmem() / 1024 ** 3).toFixed(1)} GB RAM; ` +
        "Mel-Band RoFormer may run out of memory. Close other apps, or use HTDemucs/Spleeter."
      : null,
  };
  jobs.set(job.id, job);
  jobQueue.push(job.id);
  void pumpJobs();
  return job;
}

export function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return null;
  if (job.status === "queued") {
    job.status = "cancelled";
    job.stage = "cancelled";
    job.finishedAt = Date.now();
    job.wav = null;
    const at = jobQueue.indexOf(id);
    if (at >= 0) jobQueue.splice(at, 1);
  } else if (job.status === "running") {
    job.status = "cancelled";
    job.stage = "cancelled";
    job.child?.kill("SIGTERM");
    const child = job.child;
    setTimeout(() => child?.kill("SIGKILL"), 5000).unref?.();
  }
  return job;
}

export const getJob = (id) => { sweepJobs(); return jobs.get(id) ?? null; };

export function audioSeparatorCandidates(env = process.env, home = homedir()) {
  return [
    env.OOP_AUDIO_SEPARATOR,
    env.VIRTUAL_ENV && join(env.VIRTUAL_ENV, "bin", "audio-separator"),
    join(home, "oop-venv", "bin", "audio-separator"),
    join(home, ".local", "bin", "audio-separator"),
    "audio-separator",
  ].filter(Boolean);
}

export function pythonCandidates(env = process.env, home = homedir()) {
  return [
    env.OOP_PYTHON,
    join(home, "oop-venv", "bin", "python"),
    "python3",
    "python",
  ].filter(Boolean);
}

async function findExecutable(candidates) {
  for (const candidate of candidates) {
    if (!candidate.includes("/")) {
      if (await which(candidate)) return candidate;
    } else {
      try { await access(candidate, constants.X_OK); return candidate; } catch { /* next */ }
    }
  }
  return null;
}

const findAudioSeparator = () => findExecutable(audioSeparatorCandidates());

/** First python that can import onnxruntime+numpy (cached; import is slow). */
let scnetPythonCache;
async function findScnetPython() {
  if (scnetPythonCache !== undefined) return scnetPythonCache;
  scnetPythonCache = null;
  for (const candidate of pythonCandidates()) {
    const python = candidate.includes("/") ? await findExecutable([candidate]) : await which(candidate);
    if (!python) continue;
    try {
      await execFileAsync(python, ["-c", "import onnxruntime, numpy"],
        { timeout: 60_000, maxBuffer: 1024 * 1024 });
      scnetPythonCache = python;
      break;
    } catch { /* try the next python */ }
  }
  return scnetPythonCache;
}

const SCNET_INSTALL_HINT =
  "SCNet companion separation needs Python onnxruntime+numpy: Android/Termux " +
  "`pkg install python-onnxruntime python-numpy` (then restart the companion); " +
  "computer `pip install onnxruntime numpy`. Or switch Settings > Where separation " +
  "runs back to This device -- SCNet also runs in the browser.";
const AUDIO_SEPARATOR_HINT =
  "This model needs audio-separator on the companion (looked on PATH, in " +
  "~/oop-venv and ~/.local/bin). Android/Termux: Termux python-torch package + " +
  "audio-separator in ~/oop-venv (see docs/termux-setup-changelog.md); computer: " +
  "`uv tool install audio-separator`. SCNet 4-stem needs none of that -- it runs " +
  "via onnxruntime (pkg install python-onnxruntime python-numpy).";

/** Cache/work dirs under HOME: Termux has no /tmp (bug #7). */
function companionCacheDir() {
  return process.env.OOP_CACHE_DIR || join(homedir(), ".cache", "out-of-pitch-companion");
}
async function makeWorkDir() {
  const base = join(companionCacheDir(), "tmp");
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, "oop-sep-"));
}

/**
 * Download+cache one companion model file, verifying sha256/size when
 * pinned. Node fetch first; curl as fallback (proxy envs, flaky
 * networks -- curl retries/resumes better).
 */
async function ensureModelFile(dir, { name, url, sha256, sizeBytes }) {
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  const digest = (buf) => createHash("sha256").update(buf).digest("hex");
  const valid = (buf) => buf.length > 0 &&
    (!sizeBytes || buf.length === sizeBytes) &&
    (!sha256 || digest(buf) === sha256);
  try {
    if (valid(await readFile(path))) return path;
  } catch { /* not downloaded yet */ }
  let bytes = null;
  let fetchError = "";
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (err) {
    fetchError = String(err.message || err);
  }
  if (!bytes || !valid(bytes)) {
    try {
      await run("curl", ["-fL", "--retry", "3", "--retry-all-errors", "-o", `${path}.part`, url]);
      bytes = await readFile(`${path}.part`);
    } catch (err) {
      throw new Error(`Downloading ${name} failed (${fetchError || "size/sha256 mismatch"}; ` +
        `curl fallback: ${String(err.stderr || err.message).slice(-200)}). ` +
        `Check the companion's network and tap Separate again -- the download is cached once it succeeds.`);
    }
  }
  if (!valid(bytes)) throw new Error(`Downloaded ${name} failed its size/sha256 check; not using it.`);
  await writeFile(`${path}.part`, bytes);
  await rename(`${path}.part`, path);
  return path;
}

async function findCompanionScript(fileName) {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, fileName),
    join(here, "..", "companion", fileName),
    join(here, "..", "public", "companion", fileName),
  ];
  for (const candidate of candidates) {
    try { await access(candidate, constants.R_OK); return candidate; } catch { /* next */ }
  }
  return null;
}

/** Parse the trailing `meta {json}` line a separation script prints. */
export function parseScriptMeta(stdout) {
  const line = String(stdout ?? "").split("\n").reverse()
    .find((l) => l.startsWith("meta "));
  if (!line) return null;
  try { return JSON.parse(line.slice(5)); } catch { return null; }
}

async function nativePythonOr501(scriptName, hint) {
  const script = await findCompanionScript(scriptName);
  if (!script) {
    const err = new Error(`${scriptName} is missing next to the companion server. ` +
      "Update the companion (phone: UPDATE=1 zsh ~/companion-termux.zsh).");
    err.status = 501;
    throw err;
  }
  const python = await findScnetPython();
  if (!python) {
    const err = new Error(hint);
    err.status = 501;
    throw err;
  }
  return { script, python };
}

async function readStems(dir, names) {
  const stems = [];
  for (const name of names) {
    stems.push({ name, wavBase64: (await readFile(join(dir, `${name}.wav`))).toString("base64") });
  }
  return stems;
}

/** Native SCNet separation; returns {stems, meta} in stem order. */
async function runScnetSeparation(modelFile, wavBuffer, heaviness) {
  const { script, python } = await nativePythonOr501("scnet_separate.py", SCNET_INSTALL_HINT);
  const modelPath = await ensureModelFile(companionModelDir(),
    { name: modelFile, ...SCNET_MODELS[modelFile] });
  const dir = await makeWorkDir();
  try {
    await writeFile(join(dir, "input.wav"), wavBuffer);
    let stdout;
    try {
      ({ stdout } = await run(python, [script, "--model", modelPath,
        "--input", join(dir, "input.wav"), "--output-dir", dir, "--heaviness", heaviness]));
    } catch (err) {
      const detail = String(err.stderr || err.message).slice(-600);
      throw new Error(`Native SCNet separation failed: ${detail}`);
    }
    return { stems: await readStems(dir, ["drums", "bass", "other", "vocals"]),
             meta: parseScriptMeta(stdout) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const SPLEETER_INSTALL_HINT =
  "Spleeter companion separation needs Python onnxruntime+numpy: Android/Termux " +
  "`pkg install python-onnxruntime python-numpy` (then restart the companion); " +
  "computer `pip install onnxruntime numpy`. Or switch Settings > Where separation " +
  "runs back to This device -- Spleeter also runs in the browser (slower).";

/** Native Spleeter separation (speed bundle); returns {stems, meta}. */
async function runSpleeterSeparation(modelId, wavBuffer, heaviness) {
  const spec = SPLEETER_MODELS[modelId];
  const { script, python } = await nativePythonOr501("spleeter_separate.py", SPLEETER_INSTALL_HINT);
  const modelDir = join(companionModelDir(), modelId);
  for (const file of spec.files) await ensureModelFile(modelDir, file);
  const dir = await makeWorkDir();
  try {
    await writeFile(join(dir, "input.wav"), wavBuffer);
    let stdout;
    try {
      ({ stdout } = await run(python, [script, "--model-dir", modelDir,
        "--stems", spec.stems.join(","), "--input", join(dir, "input.wav"),
        "--output-dir", dir, "--heaviness", heaviness]));
    } catch (err) {
      const detail = String(err.stderr || err.message).slice(-600);
      throw new Error(`Native Spleeter separation failed: ${detail}`);
    }
    console.log(`spleeter ${modelId} heaviness=${heaviness} ` +
      `threads=${spleeterThreads(heaviness)} meta=${JSON.stringify(parseScriptMeta(stdout))}`);
    return { stems: await readStems(dir, spec.stems), meta: parseScriptMeta(stdout) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const MDX_INSTALL_HINT =
  "MDX companion separation needs Python onnxruntime+numpy: Android/Termux " +
  "`pkg install python-onnxruntime python-numpy` (then restart the companion); " +
  "computer `pip install onnxruntime numpy`. Or switch Settings > Where separation " +
  "runs back to This device -- these MDX models also run in the browser (slower).";

/** Native MDX separation (MDX_NATIVE_MODELS); returns {stems, meta}. */
async function runMdxSeparation(modelId, wavBuffer, heaviness) {
  const spec = MDX_NATIVE_MODELS[modelId];
  const { script, python } = await nativePythonOr501("mdx_separate.py", MDX_INSTALL_HINT);
  const modelPath = await ensureModelFile(join(companionModelDir(), modelId), spec.file);
  const dir = await makeWorkDir();
  try {
    await writeFile(join(dir, "input.wav"), wavBuffer);
    let stdout;
    try {
      ({ stdout } = await run(python, [script, "--model", modelPath,
        "--dim-f", String(spec.dimF), "--dim-t", String(spec.dimT),
        "--n-fft", String(spec.nFft), "--compensate", String(spec.compensate),
        "--primary-stem", spec.primaryStem, "--residual-stem", spec.residualStem,
        "--input", join(dir, "input.wav"), "--output-dir", dir,
        "--heaviness", heaviness]));
    } catch (err) {
      const detail = String(err.stderr || err.message).slice(-600);
      throw new Error(`Native MDX separation (${modelId}) failed: ${detail}`);
    }
    console.log(`mdx ${modelId} heaviness=${heaviness} ` +
      `meta=${JSON.stringify(parseScriptMeta(stdout))}`);
    return { stems: await readStems(dir, spec.stems), meta: parseScriptMeta(stdout) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const WHISPER_INSTALL_HINT =
  "Whisper transcription needs Python onnxruntime+numpy on the companion: " +
  "Android/Termux `pkg install python-onnxruntime python-numpy` (then restart " +
  "the companion); computer `pip install onnxruntime numpy`. Update the " +
  "companion too (phone: UPDATE=1 zsh ~/companion-termux.zsh).";

/** Parse one whisper_transcribe.py stdout line (pure; unit-tested). */
export function parseWhisperLine(line) {
  const text = String(line ?? "").trim();
  for (const kind of ["progress", "result"]) {
    if (text.startsWith(`${kind} `)) {
      try { return { kind, data: JSON.parse(text.slice(kind.length + 1)) }; }
      catch { return null; }
    }
  }
  return null;
}

/** Whisper models + whether their files are already downloaded. */
export async function whisperModelsStatus(modelDir = companionModelDir()) {
  const { readdir } = await import("node:fs/promises");
  const status = [];
  for (const [id, spec] of Object.entries(WHISPER_MODELS)) {
    let present = [];
    try { present = await readdir(join(modelDir, id)); } catch { /* none yet */ }
    status.push({
      id, label: spec.label,
      downloaded: spec.files.every((file) => present.includes(file.name)),
      downloadNote: spec.downloadNote,
    });
  }
  return status;
}

/**
 * Whisper transcription job (v0.7.35): spawn whisper_transcribe.py so
 * window progress streams and cancel kills the child. Returns
 * {segments, language, durationSec, provider, totalMs, model}.
 */
async function runTranscription(modelId, wavBuffer, language, opts = {}) {
  const spec = WHISPER_MODELS[modelId];
  const { script, python } = await nativePythonOr501(
    "whisper_transcribe.py", WHISPER_INSTALL_HINT);
  const modelDir = join(companionModelDir(), modelId);
  const downloaded = (await whisperModelsStatus())
    .find((entry) => entry.id === modelId)?.downloaded;
  opts.onProgress?.({ stage: downloaded ? "loading-model" : "downloading-model",
    percent: null });
  for (const file of spec.files) await ensureModelFile(modelDir, file);
  const dir = await makeWorkDir();
  try {
    const inputPath = join(dir, "input.wav");
    await writeFile(inputPath, wavBuffer);
    opts.onProgress?.({ stage: "transcribing", percent: 0 });
    const result = await new Promise((resolve, reject) => {
      const child = spawn(python, [script,
        "--model-dir", modelDir, "--input", inputPath,
        "--language", normalizeWhisperLanguage(language),
        "--threads", String(COMPANION_THREADS)],
        { env: companionThreadEnv() });
      opts.registerChild?.(child);
      let tail = "";
      let parsed = null;
      const timer = setTimeout(
        () => child.kill("SIGKILL"), opts.timeoutMs ?? JOB_TIMEOUT_MS);
      const onData = (chunk) => {
        const text = String(chunk);
        tail = (tail + text).slice(-2000);
        for (const line of text.split(/[\r\n]+/)) {
          const event = parseWhisperLine(line);
          if (!event) continue;
          if (event.kind === "progress") {
            opts.onProgress?.({ stage: "transcribing",
              percent: event.data.percent ?? null });
          } else parsed = event.data;
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", (chunk) => {
        tail = (tail + String(chunk)).slice(-2000);
      });
      child.on("error", (err) => { clearTimeout(timer); reject(err); });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        if (code === 0 && parsed) resolve(parsed);
        else if (signal) {
          const err = new Error(`Whisper transcription stopped (${signal})`);
          err.cancelled = true;
          reject(err);
        } else reject(new Error(
          `Whisper transcription failed (${modelId}): ${tail.slice(-600)}`));
      });
    });
    console.log(`whisper ${modelId} language=${result.language} ` +
      `segments=${result.segments?.length ?? 0} totalMs=${result.totalMs} ` +
      `provider=${result.provider}`);
    return { ...result, model: modelId };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export const COMPANION_VERSION = (() => {
  try { return readFileSync(join(dirname(fileURLToPath(import.meta.url)), "VERSION"), "utf8").trim(); }
  catch { return "unknown"; }
})();
export async function checkForUpdate(fetchImpl = fetch) {
  try {
    const r = await fetchImpl("https://raw.githubusercontent.com/jon44ai-svg/out-of-pitch/main/package.json");
    const latest = (await r.json()).version;
    return { current: COMPANION_VERSION, latest, updateAvailable: latest !== COMPANION_VERSION,
      updateCommand: "UPDATE=1 zsh ~/companion-termux.zsh" };
  } catch (e) { return { current: COMPANION_VERSION, latest: null, updateAvailable: false, error: String(e) }; }
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (!isAllowedRequest(req.headers)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Origin or Host not allowed" }));
    }
    if (req.method === "OPTIONS") { cors(res); res.writeHead(204); return res.end(); }
    if (url.pathname === "/health") {
      return json(res, 200, { ok: true, service: "out-of-pitch-companion", version: COMPANION_VERSION, grayjayPluginConfig: GRAYJAY_YT_CONFIG });
    }
    if (url.pathname === "/update-check") {
      return json(res, 200, await checkForUpdate());
    }
    if (url.pathname === "/capabilities") {
      const [sep, scnetPython, qualityModels, whisperModels] =
        await Promise.all([findAudioSeparator(), findScnetPython(),
          qualityModelsStatus(), whisperModelsStatus()]);
      const engines = [
        scnetPython && "SCNet 4-stem (onnxruntime, native)",
        scnetPython && "Spleeter 2/4-stem (onnxruntime XNNPACK/CPU, native)",
        scnetPython && "MDX vocals/karaoke/instrumental (onnxruntime XNNPACK/CPU, native)",
        scnetPython && "Whisper lyrics transcription (onnxruntime, native)",
        sep && "audio-separator (native)",
      ].filter(Boolean);
      return json(res, 200, {
        ok: true, version: COMPANION_VERSION, youtube: true, suggest: true,
        separation: engines.length > 0,
        separationEngine: engines.join(" + ") || null,
        scnet: !!scnetPython,
        spleeter: !!scnetPython,
        vocFt4x: !!scnetPython,
        audioSeparator: !!sep,
        // Speed bundle: native thread caps actually in force.
        threads: { companion: COMPANION_THREADS, spleeter: SPLEETER_THREADS },
        // Roadmap #3b: job API (progress/cancel for long quality runs)
        // + RAM so the PWA can warn before a Mel-Band run OOMs.
        jobs: true,
        // v0.7.35: Whisper transcription job type (lyrics fallback).
        transcribe: !!scnetPython,
        whisperModels,
        memory: { totalBytes: totalmem(), freeBytes: freemem() },
        qualityModels,
        hint: engines.length ? null : SCNET_INSTALL_HINT,
      });
    }
    if (url.pathname === "/separate" && req.method === "POST") {
      // Native companion separation: PWA sends WAV, companion returns stem
      // WAVs as JSON with base64 (simple, localhost-only). SCNet runs via
      // scnet_separate.py (onnxruntime+numpy, works in Android Termux);
      // other models go to audio-separator (UVR/MDX/Demucs family). No
      // silent model substitution: SCNet means SCNet, 4 stems.
      const model = url.searchParams.get("model") || "UVR-MDX-NET-Inst_HQ_3.onnx";
      const heaviness = ["eco", "balanced", "max"].includes(url.searchParams.get("heaviness"))
        ? url.searchParams.get("heaviness") : "eco";
      const chunks = []; for await (const c of req) chunks.push(c);
      const wav = Buffer.concat(chunks);
      if (isScnetModelFile(model)) {
        try {
          return json(res, 200, await runScnetSeparation(model, wav, heaviness));
        } catch (err) {
          return json(res, err.status || 500, { error: String(err.message || err) });
        }
      }
      // Speed bundle: Spleeter by catalog model id, native onnxruntime.
      if (isSpleeterModelId(model)) {
        try {
          return json(res, 200, await runSpleeterSeparation(model, wav, heaviness));
        } catch (err) {
          return json(res, err.status || 500, { error: String(err.message || err) });
        }
      }
      // MDX variants by catalog model id, native onnxruntime.
      if (isMdxNativeModelId(model)) {
        try {
          return json(res, 200, await runMdxSeparation(model, wav, heaviness));
        } catch (err) {
          return json(res, err.status || 500, { error: String(err.message || err) });
        }
      }
      // Bare Spleeter stem filenames are ambiguous (2-stem vs 4-stem
      // vocals are different files) and audio-separator rejects them.
      // 501 makes an old PWA fall back locally instead of dead-ending.
      if (/^(vocals|accompaniment|drums|bass|piano|other)\.fp16\.onnx$/.test(model)) {
        return json(res, 501, { error: `Companion separation failed (501): ${model} does not say which Spleeter model -- update the app/companion (phone: UPDATE=1 zsh ~/companion-termux.zsh)` });
      }
      // Allowlist only (#3a): an unknown filename must not trigger an
      // arbitrary model download. 501 lets the PWA fall back locally
      // for browser-runnable models; companion-only models surface it.
      if (!isAudioSeparatorModelFile(model)) {
        return json(res, 501, { error:
          `Companion separation failed (501): ${model} is not a model this companion runs. ` +
          `Supported: ${Object.keys(AUDIO_SEPARATOR_MODELS).join(", ")} (+ SCNet). ` +
          `Update the companion if the PWA is newer (phone: UPDATE=1 zsh ~/companion-termux.zsh).` });
      }
      try {
        return json(res, 200, await runAudioSeparator(model, wav, heaviness,
          { timeoutMs: 30 * 60_000 }));
      } catch (err) {
        return json(res, err.status || 500, { error: String(err.message || err) });
      }
    }
    // Roadmap #3b job API: long quality runs with progress + cancel.
    // POST /jobs?model=&heaviness= (WAV body) -> 202 {id,...};
    // POST /jobs?type=transcribe&model=whisper-base&language=auto|en|he
    // (v0.7.35 Whisper lyrics); GET /jobs/:id -> status;
    // GET /jobs/:id/result -> stems or transcript segments;
    // POST /jobs/:id/cancel. One heavy job at a time, queue reported.
    if (url.pathname === "/jobs" && req.method === "POST") {
      const model = url.searchParams.get("model") || "";
      const heaviness = ["eco", "balanced", "max"].includes(url.searchParams.get("heaviness"))
        ? url.searchParams.get("heaviness") : "eco";
      if (url.searchParams.get("type") === "transcribe") {
        if (!isWhisperModelId(model)) {
          return json(res, 501, { error:
            `Companion transcription runs Whisper models only; ${model} is not one. ` +
            `Supported: ${Object.keys(WHISPER_MODELS).join(", ")}. ` +
            "Update the companion if the app is newer " +
            "(phone: UPDATE=1 zsh ~/companion-termux.zsh)." });
        }
        if (!(await findScnetPython())) {
          return json(res, 501, { error: WHISPER_INSTALL_HINT });
        }
        const chunks = []; for await (const c of req) chunks.push(c);
        const job = createJob(model, heaviness, Buffer.concat(chunks), {
          type: "transcribe",
          language: url.searchParams.get("language") || "auto",
        });
        return json(res, 202, jobStatus(job));
      }
      if (!isAudioSeparatorModelFile(model)) {
        return json(res, 501, { error:
          `Companion jobs run audio-separator models only; ${model} is not one. ` +
          `Supported: ${Object.keys(AUDIO_SEPARATOR_MODELS).join(", ")}. ` +
          "Fast native models use /separate." });
      }
      if (!(await findAudioSeparator())) {
        return json(res, 501, { error: AUDIO_SEPARATOR_HINT });
      }
      const chunks = []; for await (const c of req) chunks.push(c);
      const job = createJob(model, heaviness, Buffer.concat(chunks));
      return json(res, 202, jobStatus(job));
    }
    const jobMatch = url.pathname.match(/^\/jobs\/([\w-]+)(\/result|\/cancel)?$/);
    if (jobMatch) {
      const job = getJob(jobMatch[1]);
      if (!job) {
        return json(res, 404, { error: "Unknown or expired job (results are kept 30 min)." });
      }
      if (jobMatch[2] === "/cancel" && req.method === "POST") {
        return json(res, 200, jobStatus(cancelJob(job.id)));
      }
      if (jobMatch[2] === "/result" && req.method === "GET") {
        if (job.status !== "done") {
          return json(res, 409, { error: `Job is ${job.status}, no stems yet.`,
            ...jobStatus(job) });
        }
        return json(res, 200, job.result);
      }
      if (!jobMatch[2] && req.method === "GET") return json(res, 200, jobStatus(job));
      return json(res, 405, { error: "Method not allowed for this job route." });
    }
    if (url.pathname === "/youtube/search") {
      const query = (url.searchParams.get("q") || "").trim();
      if (!query) return json(res, 400, { error: "Missing ?q=" });
      if (query.length > 200) return json(res, 400, { error: "Query too long (max 200 chars)" });
      const limit = Math.min(25, Math.max(1, Number(url.searchParams.get("limit")) || 12));
      return json(res, 200, await youtubeSearch(query, limit));
    }
    if (url.pathname === "/youtube/suggest") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return json(res, 200, { suggestions: [] });
      // YouTube autocomplete (same source the site's search box uses).
      const upstream = await fetch(
        `https://suggestqueries.google.com/complete/search?client=youtube&ds=yt&q=${encodeURIComponent(q)}`,
        { headers: { "User-Agent": "Mozilla/5.0" } },
      );
      const text = await upstream.text();
      const match = text.match(/\[\s*"[^"]*"\s*,\s*(\[[\s\S]*?\])\s*[,\]]/);
      let suggestions = [];
      try {
        const parsed = JSON.parse(match ? match[1] : "[]");
        suggestions = parsed.map((x) => (Array.isArray(x) ? x[0] : x)).filter(Boolean).slice(0, 8);
      } catch { suggestions = []; }
      return json(res, 200, { suggestions });
    }
    if (url.pathname === "/youtube/formats") {
      const videoUrl = youtubeUrl(url.searchParams.get("url"));
      if (!videoUrl) return json(res, 400, { error: "?url= must be a YouTube link" });
      return json(res, 200, await youtubeFormats(videoUrl));
    }
    if (url.pathname === "/youtube/download") {
      const video = url.searchParams.get("video");
      const format = url.searchParams.get("format");
      if (video && format) {
        const videoUrl = youtubeUrl(video);
        if (!videoUrl) return json(res, 400, { error: "?video= must be a YouTube link" });
        return streamYtDlpDownload(res, videoUrl, format);
      }
      const target = url.searchParams.get("url");
      if (!target) return json(res, 400, { error: "Missing ?video=&format= (or legacy ?url=)" });
      return await proxyDownload(req, res, target);
    }
    return json(res, 404, { error: "Not found" });
  } catch (err) {
    return json(res, 500, { error: String(err.message || err) });
  }
});

// Only listen when run directly (tests import normalizeSearchEntries).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`out-of-pitch companion on http://localhost:${PORT} (YouTube source only; everything else runs in the PWA)`);
  });
}
