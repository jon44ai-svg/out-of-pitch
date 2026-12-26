import type { AudioModel, Stem } from "../types";
import { encodeWav } from "../audio/audio";
import { perfFor, type ProgressDetail, type SeparateOptions, type SeparationEngine } from "./engine";
import { mdxParamsFor, type MdxParams } from "./mdx";
import { makeStem16 } from "../audio/pcm16";

/**
 * Roadmap #2: native ORT separation in the APK. Whole-job: the song
 * WAV is staged to app storage in chunks, Java runs the model
 * (slice 1 Spleeter, slice 2 MDX-Net, slice 3 SCNet; STFT/iSTFT + ORT Android
 * XNNPACK, foreground service with progress/Cancel), stem WAVs are
 * read back in chunks. No per-segment tensor traffic over the
 * Capacitor bridge. Any native failure (except user cancel) falls
 * back to the worker engine with the reason reported — never a dead
 * end, never silent.
 */

export interface NativeStemDescriptor {
  name: string;
  modelId: string;
  file: string;
  url: string;
  sha256: string;
  sizeBytes: number;
}

export interface NativeMdxDescriptor {
  model: NativeStemDescriptor;
  params: MdxParams;
}

/** Persisted native job record (filesDir/native-jobs/<id>/job.json).
 *  Survives app kill: staged input.wav + request stay on disk, so a
 *  later launch can offer resume/restart honestly. Segment-level
 *  checkpoints are NOT persisted (float accumulators ~85 MB/stem;
 *  write cost + flash wear) — resume re-runs segments from the staged
 *  song with the model already cached, except state "done" where the
 *  finished stem WAVs are read back directly. */
export interface NativeJobRecord {
  jobId: string;
  state: "staging" | "separating" | "done" | "failed";
  modelId: string;
  modelName: string;
  engine: string;
  songTitle: string;
  startedAt: number;
  segmentIndex: number;
  segmentCount: number;
  inputBytes: number;
  wavBytes: number;
  error?: string;
}

/** Resumable = staged song complete on disk (or stems already done). */
export function nativeJobResumable(job: NativeJobRecord): boolean {
  if (job.state === "done") return true;
  return job.wavBytes > 0 && job.inputBytes >= job.wavBytes;
}

export interface NativeJobResult {
  stems: { name: string; path: string; sizeBytes: number }[];
  provider: string;
  threads: number;
  segmentMsMedian: number;
}

export interface NativePlugin {
  capabilities(): Promise<{ available: boolean; nativeSpleeter?: boolean; nativeMdx?: boolean; nativeScnet?: boolean }>;
  stageBegin(opts: { jobId: string; metaJson?: string }): Promise<unknown>;
  listJobs(): Promise<{ jobs: NativeJobRecord[] }>;
  resumeJob(opts: { jobId: string }): Promise<NativeJobResult>;
  stageChunk(opts: { jobId: string; base64: string }): Promise<unknown>;
  separateSpleeter(opts: {
    jobId: string;
    stems: NativeStemDescriptor[];
    threads: number;
    overlapFraction: number;
    requestJson?: string;
  }): Promise<NativeJobResult>;
  separateMdx(opts: {
    jobId: string;
    model: NativeStemDescriptor;
    params: MdxParams;
    threads: number;
    overlapFraction: number;
    requestJson?: string;
  }): Promise<NativeJobResult>;
  separateScnet(opts: {
    jobId: string;
    model: NativeStemDescriptor;
    threads: number;
    stepFraction: number;
    requestJson?: string;
  }): Promise<NativeJobResult>;
  cancel(opts: { jobId: string }): Promise<unknown>;
  readChunk(opts: { path: string; offset: number; length: number }):
    Promise<{ base64: string; bytesRead: number }>;
  cleanup(opts: { jobId: string }): Promise<unknown>;
  addListener(
    event: "nativeProgress",
    cb: (e: { jobId: string; fraction: number; segmentIndex: number; segmentCount: number }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

/** The Capacitor global the native shell injects; absent in PWA/tests. */
export function nativePlugin(target: unknown = globalThis): NativePlugin | null {
  try {
    const cap = (target as { Capacitor?: { Plugins?: Record<string, unknown> } } | null)?.Capacitor;
    const plugin = cap?.Plugins?.NativeOrt as NativePlugin | undefined;
    return plugin && typeof plugin.separateSpleeter === "function" ? plugin : null;
  } catch {
    return null;
  }
}

/**
 * Routing: native only in the APK, only Spleeter/MDX/SCNet (slices 1-3),
 * never for a checkpoint resume (native has no segment checkpoints),
 * and only when the user picked "native" or hasn't explicitly picked
 * a mode (auto prefers native; explicit "local" means web engine).
 */
export function shouldUseNative(opts: {
  nativeApp: boolean;
  engineKey: string | undefined;
  computeMode: string;
  computeModeExplicit: boolean | undefined;
  resume: boolean;
}): boolean {
  if (!opts.nativeApp || opts.resume) return false;
  if (opts.engineKey !== "spleeter" && opts.engineKey !== "mdx" && opts.engineKey !== "scnet") return false;
  if (opts.computeMode === "native") return true;
  return opts.computeMode === "local" && !opts.computeModeExplicit;
}

export function stemDescriptors(model: AudioModel): NativeStemDescriptor[] {
  const stemNames = model.stems?.length
    ? model.stems
    : model.files.map((f) => f.name.split(".")[0]);
  return stemNames.map((name) => {
    const file = model.files.find((f) => f.name.toLowerCase().startsWith(name.toLowerCase()));
    if (!file) throw new Error(`${model.name}: no model file for stem "${name}".`);
    return {
      name,
      modelId: model.id,
      file: file.name,
      url: file.url,
      sha256: file.sha256 ?? "",
      sizeBytes: file.sizeBytes,
    };
  });
}

/** Single-file MDX descriptor + catalog params for the Java engine. */
export function mdxDescriptor(model: AudioModel): NativeMdxDescriptor {
  const file = model.files.find((f) => f.name.endsWith(".onnx")) ?? model.files[0];
  if (!file) throw new Error(`${model.name}: no model file in catalog.`);
  return {
    model: {
      name: model.id,
      modelId: model.id,
      file: file.name,
      url: file.url,
      sha256: file.sha256 ?? "",
      sizeBytes: file.sizeBytes,
    },
    params: mdxParamsFor(model.id),
  };
}

/** SCNet graph stem order; catalog must agree (scnet.ts check). */
export const SCNET_NATIVE_STEMS = ["drums", "bass", "other", "vocals"] as const;

/** Single-file SCNet descriptor (int8 + large share the pipeline). */
export function scnetDescriptor(model: AudioModel): NativeStemDescriptor {
  if (model.stems?.length && model.stems.join("|") !== SCNET_NATIVE_STEMS.join("|")) {
    throw new Error(
      `${model.name}: catalog stems (${model.stems.join("|")}) do not match SCNet graph order (${SCNET_NATIVE_STEMS.join("|")}).`,
    );
  }
  const file = model.files.find((f) => f.name.endsWith(".onnx")) ?? model.files[0];
  if (!file) throw new Error(`${model.name}: no model file in catalog.`);
  return {
    name: model.id,
    modelId: model.id,
    file: file.name,
    url: file.url,
    sha256: file.sha256 ?? "",
    sizeBytes: file.sizeBytes,
  };
}

const CHUNK_BYTES = 512 * 1024;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Parse the 16-bit stereo WAV the native side writes (chunk-walking)
 *  straight into Int16 stem storage — no float intermediate. */
export function parseWav16(bytes: Uint8Array): { pcm16: Int16Array; sampleRate: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(
    bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  if (bytes.length < 44 || tag(0) !== "RIFF") throw new Error("Native stem is not a WAV file.");
  let pos = 12;
  let sampleRate = 44100;
  while (pos + 8 <= bytes.length) {
    const id = tag(pos);
    const size = view.getUint32(pos + 4, true);
    if (id === "fmt ") {
      sampleRate = view.getUint32(pos + 12, true);
    } else if (id === "data") {
      const start = pos + 8;
      const samples = Math.floor(Math.min(size, bytes.length - start) / 2);
      const pcm16 = new Int16Array(samples);
      for (let i = 0; i < samples; i++) pcm16[i] = view.getInt16(start + i * 2, true);
      return { pcm16, sampleRate };
    }
    pos += 8 + size + (size & 1);
  }
  throw new Error("Native stem WAV has no data chunk.");
}

export interface NativeRunMeta {
  provider: string;
  threads: number;
  segmentMsMedian: number;
}

export class NativeEngine implements SeparationEngine {
  readonly modelId: string;
  readonly transport = "native" as const;
  lastMeta: NativeRunMeta | null = null;

  constructor(
    private readonly model: AudioModel,
    private readonly plugin: NativePlugin,
  ) {
    this.modelId = model.id;
  }

  async separate(
    stereoPcm: Float32Array,
    sampleRate: number,
    onProgress: (fraction: number, detail?: ProgressDetail) => void,
    signal?: AbortSignal,
    options?: SeparateOptions,
  ): Promise<Stem[]> {
    // v0.7.39 immediate cancel: settle the UI promise on abort even
    // while a native ORT segment (uninterruptible, up to ~25 s for
    // Kim) is still running; the Java cancel flag stops it at the
    // next frame/segment boundary in the background.
    if (!signal) return this.separateInner(stereoPcm, sampleRate, onProgress, signal, options);
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error("Separation cancelled."));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([
        this.separateInner(stereoPcm, sampleRate, onProgress, signal, options),
        aborted,
      ]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async separateInner(
    stereoPcm: Float32Array,
    sampleRate: number,
    onProgress: (fraction: number, detail?: ProgressDetail) => void,
    signal?: AbortSignal,
    options?: SeparateOptions,
  ): Promise<Stem[]> {
    if (signal?.aborted) throw new Error("Separation cancelled.");
    const perf = perfFor(options);
    const jobId = `job-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
    const onAbort = () => void this.plugin.cancel({ jobId }).catch(() => undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    const listener = await this.plugin.addListener("nativeProgress", (e) => {
      if (e.jobId !== jobId) return;
      onProgress(e.fraction, { segmentIndex: e.segmentIndex, segmentCount: e.segmentCount });
    });
    try {
      options?.onPhase?.("loading");
      const wav = new Uint8Array(await encodeWav(stereoPcm, sampleRate).arrayBuffer());
      await this.plugin.stageBegin({
        jobId,
        metaJson: JSON.stringify({
          modelId: this.model.id, modelName: this.model.name,
          engine: this.model.engine ?? "", songTitle: options?.songTitle ?? "",
          wavBytes: wav.length, sampleRate,
        }),
      });
      for (let offset = 0; offset < wav.length; offset += CHUNK_BYTES) {
        if (signal?.aborted) throw new Error("Separation cancelled.");
        await this.plugin.stageChunk({
          jobId,
          base64: bytesToBase64(wav.subarray(offset, offset + CHUNK_BYTES)),
        });
      }
      options?.onPhase?.("separating");
      // Cap 4: 6 XNNPACK+DSP threads OOM-crashed resume (v0.7.36).
      const threads = Math.max(1, Math.min(4, perf.threads || 4));
      // requestJson persists the exact call in job.json so a later
      // launch can replay it (resumeJob) after an app kill.
      let result: NativeJobResult;
      if (this.model.engine === "scnet") {
        const args = { model: scnetDescriptor(this.model),
          threads, stepFraction: perf.stepFraction };
        result = await this.plugin.separateScnet({
          jobId, ...args,
          requestJson: JSON.stringify({ engine: "scnet", ...args }),
        });
      } else if (this.model.engine === "mdx") {
        const args = { ...mdxDescriptor(this.model),
          threads, overlapFraction: perf.overlapFraction };
        result = await this.plugin.separateMdx({
          jobId, ...args,
          requestJson: JSON.stringify({ engine: "mdx", ...args }),
        });
      } else {
        const args = { stems: stemDescriptors(this.model),
          threads, overlapFraction: perf.overlapFraction };
        result = await this.plugin.separateSpleeter({
          jobId, ...args,
          requestJson: JSON.stringify({ engine: "spleeter", ...args }),
        });
      }
      this.lastMeta = {
        provider: result.provider,
        threads: result.threads,
        segmentMsMedian: result.segmentMsMedian,
      };
      options?.onProvider?.({
        actualProvider: "native",
        wasmThreads: result.threads,
        webgpuError: `${result.provider}, ${result.segmentMsMedian}ms/segment`,
      });
      const stems = await readNativeStems(this.plugin, result);
      onProgress(1);
      return stems;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await listener.remove().catch(() => undefined);
      if (!signal?.aborted) {
        await this.plugin.cleanup({ jobId }).catch(() => undefined);
      }
    }
  }

  async dispose(): Promise<void> { /* sessions live and die inside the job */ }
}

/** Read finished stem WAVs back in chunks into Int16 stems. */
export async function readNativeStems(
  plugin: NativePlugin, result: NativeJobResult,
): Promise<Stem[]> {
  const stems: Stem[] = [];
  for (const stem of result.stems) {
    const bytes = new Uint8Array(stem.sizeBytes);
    let offset = 0;
    while (offset < stem.sizeBytes) {
      const chunk = await plugin.readChunk({
        path: stem.path, offset, length: CHUNK_BYTES,
      });
      if (chunk.bytesRead <= 0) throw new Error(`Native stem ${stem.name} truncated.`);
      bytes.set(base64ToBytes(chunk.base64), offset);
      offset += chunk.bytesRead;
    }
    const decoded = parseWav16(bytes);
    stems.push(makeStem16(stem.name, decoded.pcm16, decoded.sampleRate));
  }
  return stems;
}

/** Orphaned native jobs from a killed app session, newest first. */
export async function listOrphanNativeJobs(
  plugin: NativePlugin,
): Promise<NativeJobRecord[]> {
  if (typeof plugin.listJobs !== "function") return [];
  const { jobs } = await plugin.listJobs();
  return [...jobs].sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * Resume an orphaned native job: state "done" reads stems straight
 * back; otherwise Java replays the persisted request against the
 * staged song (segments restart — no segment checkpoints, by design).
 * Cleans the job dir up on success; on failure the record stays so
 * the user can retry or discard.
 */
export async function resumeNativeJob(
  plugin: NativePlugin,
  job: NativeJobRecord,
  onProgress: (fraction: number, detail?: ProgressDetail) => void,
  signal?: AbortSignal,
): Promise<{ stems: Stem[]; meta: NativeRunMeta }> {
  if (!nativeJobResumable(job)) {
    throw new Error("That separation was interrupted while the song was still " +
      "being copied into the app — discard it and separate again.");
  }
  const onAbort = () => void plugin.cancel({ jobId: job.jobId }).catch(() => undefined);
  signal?.addEventListener("abort", onAbort, { once: true });
  const listener = await plugin.addListener("nativeProgress", (e) => {
    if (e.jobId !== job.jobId) return;
    onProgress(e.fraction, { segmentIndex: e.segmentIndex, segmentCount: e.segmentCount });
  });
  try {
    const result = await plugin.resumeJob({ jobId: job.jobId });
    const stems = await readNativeStems(plugin, result);
    onProgress(1);
    await plugin.cleanup({ jobId: job.jobId }).catch(() => undefined);
    return {
      stems,
      meta: {
        provider: result.provider, threads: result.threads,
        segmentMsMedian: result.segmentMsMedian,
      },
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await listener.remove().catch(() => undefined);
  }
}

/** Slice-1 name kept for callers/tests. */
export { NativeEngine as NativeSpleeterEngine };

/** Native failed even at eco settings; UI offers Retry eco / Use
 *  web explicitly instead of silently falling back to a ~25 min
 *  web run (Jon 2026-12-26). */
export class NativeFailedError extends Error {
  constructor(readonly reason: string) {
    super(`Native separation failed: ${reason}`);
    this.name = "NativeFailedError";
  }
}

export const ECO_PERF = {
  overlapFraction: 0.25, stepFraction: 0.5, dutyCycleMs: 0, threads: 2,
} as const;

/**
 * Native first; on failure (OOM etc.) retry native once at eco
 * settings (2 threads, low overlap) automatically, then surface
 * NativeFailedError for an explicit user choice. Never silently
 * downgrades a heavy model to the slow web engine.
 */
export class NativeOrFallbackEngine implements SeparationEngine {
  readonly modelId: string;
  readonly transport = "native" as const;
  readonly workerCapabilities = undefined;

  constructor(
    private readonly native: NativeEngine,
    private readonly makeFallback: () => Promise<SeparationEngine>,
    private readonly onFallback?: (reason: string) => void,
  ) {
    this.modelId = native.modelId;
  }

  async separate(
    stereoPcm: Float32Array,
    sampleRate: number,
    onProgress: (fraction: number, detail?: ProgressDetail) => void,
    signal?: AbortSignal,
    options?: SeparateOptions,
  ): Promise<Stem[]> {
    try {
      return await this.native.separate(stereoPcm, sampleRate, onProgress, signal, options);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (signal?.aborted || message.includes("cancelled")) throw err;
      const alreadyEco = (options?.perf?.threads ?? 99) <= 2 &&
        (options?.perf?.overlapFraction ?? 1) <= 0.25;
      if (!alreadyEco) {
        this.onFallback?.(`native failed (${message}) — retrying native at eco settings (2 threads, low overlap)`);
        onProgress(0);
        try {
          return await this.native.separate(stereoPcm, sampleRate, onProgress, signal, {
            ...options, heaviness: "eco", perf: { ...ECO_PERF },
          });
        } catch (ecoErr) {
          const ecoMessage = ecoErr instanceof Error ? ecoErr.message : String(ecoErr);
          if (signal?.aborted || ecoMessage.includes("cancelled")) throw ecoErr;
          throw new NativeFailedError(ecoMessage);
        }
      }
      throw new NativeFailedError(message);
    }
  }

  /** Explicit user-chosen web fallback (UI button after failure). */
  async separateViaWeb(
    stereoPcm: Float32Array,
    sampleRate: number,
    onProgress: (fraction: number, detail?: ProgressDetail) => void,
    signal?: AbortSignal,
    options?: SeparateOptions,
  ): Promise<Stem[]> {
    const fallback = await this.makeFallback();
    try {
      return await fallback.separate(stereoPcm, sampleRate, onProgress, signal, options);
    } finally {
      await fallback.dispose().catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    await this.native.dispose();
  }
}
