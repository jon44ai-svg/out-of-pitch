import type { AudioModel, Stem } from "../types";
import type { ModelStore } from "../storage/modelStore";
import type { Capabilities } from "../runtime/capabilities";
import { ENGINE_FACTORIES } from "./registry";
import type { ProgressDetail, SeparateOptions, SeparationEngine } from "./engine";
import {
  segmentToWire, wireToSegment,
  type WorkerEvent, type WorkerRequest,
} from "./worker-protocol";

/**
 * Main-thread client for the separation worker (roadmap #1). Implements
 * the same SeparationEngine contract, so App code is unchanged apart from
 * the factory. One shared worker, kept warm across jobs; respawned after
 * a hard cancel/crash. If Worker construction or the ready handshake
 * fails, falls back to the in-process engine (today's path) and says so
 * via onFallback — never a silent downgrade.
 */

export interface WorkerLike {
  postMessage(message: WorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: WorkerEvent }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}

export interface WorkerClientOptions {
  workerFactory?: () => WorkerLike;
  onFallback?: (reason: string) => void;
  readyTimeoutMs?: number;
  /** After soft cancel, terminate the worker if it hasn't answered. */
  cancelGraceMs?: number;
  /** No worker event for this long => hung; terminate + error. */
  watchdogMs?: number;
}

export type TransportEngine = SeparationEngine & {
  transport: "worker" | "main";
  workerCapabilities?: Capabilities;
};

interface Host {
  worker: WorkerLike;
  ready: Promise<Capabilities>;
  jobHandler: ((event: WorkerEvent) => void) | null;
  jobError: ((message: string) => void) | null;
  busy: boolean;
}

let host: Host | null = null;
let nextJobId = 1;

/** Test seam: drop the shared worker so each test spawns its fake. */
export function resetWorkerHostForTests(): void {
  host?.worker.terminate();
  host = null;
}

function killHost(h: Host): void {
  if (host === h) host = null;
  try { h.worker.terminate(); } catch { /* already dead */ }
}

function spawnHost(factory: () => WorkerLike, readyTimeoutMs: number): Host {
  const worker = factory();
  let resolveReady!: (caps: Capabilities) => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<Capabilities>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const h: Host = { worker, ready, jobHandler: null, jobError: null, busy: false };
  const timer = setTimeout(() => {
    killHost(h);
    rejectReady(new Error(`separation worker did not become ready within ${readyTimeoutMs} ms`));
  }, readyTimeoutMs);
  worker.onmessage = (event) => {
    const msg = event.data;
    if (msg.type === "ready") {
      clearTimeout(timer);
      resolveReady(msg.capabilities);
      return;
    }
    h.jobHandler?.(msg);
  };
  worker.onerror = (event) => {
    clearTimeout(timer);
    const message = event.message ?? "separation worker crashed";
    rejectReady(new Error(message));
    const onError = h.jobError;
    killHost(h);
    onError?.(message);
  };
  host = h;
  return h;
}

class WorkerSeparationEngine implements SeparationEngine {
  readonly modelId: string;
  readonly transport = "worker" as const;

  constructor(
    private readonly model: AudioModel,
    private readonly store: ModelStore,
    private readonly h: Host,
    readonly workerCapabilities: Capabilities,
    private readonly opts: WorkerClientOptions,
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
    if (this.h.busy) throw new Error("Separation already running in the worker.");
    if (signal?.aborted) throw new Error("Separation cancelled.");
    const h = this.h;
    const jobId = nextJobId++;
    // Copy the source PCM: the main thread keeps the original so the
    // player/UI/export stay usable during separation. The copy, stems,
    // checkpoints and resume segments all move as transferables.
    const pcmCopy = stereoPcm.slice();
    const transfer: ArrayBuffer[] = [pcmCopy.buffer as ArrayBuffer];
    const resumeSegments = options?.resumeSegments?.map((seg) => {
      const { wire, transfer: segTransfer } = segmentToWire(seg);
      transfer.push(...segTransfer);
      return wire;
    });
    let modelBytes: Record<string, ArrayBuffer> | undefined;
    if (!this.store.persistent) {
      // No OPFS: model files live in main-thread memory, post copies.
      modelBytes = {};
      for (const file of this.model.files) {
        const bytes = await this.store.readFile(this.model.id, file.name);
        if (!bytes) throw new Error(`${this.model.name} is not downloaded yet.`);
        const copy = bytes.slice(0);
        modelBytes[file.name] = copy;
        transfer.push(copy);
      }
    }

    h.busy = true;
    try {
      return await new Promise<Stem[]>((resolve, reject) => {
        let settled = false;
        let checkpointChain: Promise<void> = Promise.resolve();
        let cancelTimer: ReturnType<typeof setTimeout> | null = null;
        let watchdog: ReturnType<typeof setTimeout> | null = null;
        const watchdogMs = this.opts.watchdogMs ?? 300_000;
        const armWatchdog = () => {
          if (watchdog) clearTimeout(watchdog);
          watchdog = setTimeout(() => {
            killHost(h);
            finish(() => reject(new Error(
              "Separation worker stopped responding and was terminated. " +
              "Finished segments are checkpointed — Resume to continue.",
            )));
          }, watchdogMs);
        };
        const cleanup = () => {
          if (cancelTimer) clearTimeout(cancelTimer);
          if (watchdog) clearTimeout(watchdog);
          signal?.removeEventListener("abort", onAbort);
          if (h.jobHandler === handler) h.jobHandler = null;
          if (h.jobError === onWorkerError) h.jobError = null;
        };
        const finish = (settle: () => void) => {
          if (settled) return;
          settled = true;
          cleanup();
          // Let in-flight checkpoint saves land before the caller acts
          // (success clears checkpoints; failure offers Resume).
          void checkpointChain.catch(() => undefined).then(settle);
        };
        const onAbort = () => {
          h.worker.postMessage({ type: "cancel", jobId });
          // Hard-cancel fallback: a segment that never returns must not
          // wedge separation forever. Source PCM is safe on this thread.
          cancelTimer = setTimeout(() => {
            killHost(h);
            finish(() => reject(new Error("Separation cancelled.")));
          }, this.opts.cancelGraceMs ?? 20_000);
        };
        const onWorkerError = (message: string) => {
          finish(() => reject(new Error(
            `Separation worker crashed (${message}). ` +
            "Finished segments are checkpointed — Resume to continue.",
          )));
        };
        const handler = (msg: WorkerEvent) => {
          if (!("jobId" in msg) || msg.jobId !== jobId) return; // stale job
          armWatchdog();
          switch (msg.type) {
            case "phase":
              options?.onPhase?.(msg.phase);
              break;
            case "provider":
              options?.onProvider?.(msg.info);
              break;
            case "progress":
              onProgress(msg.fraction, msg.segmentIndex !== undefined && msg.segmentCount !== undefined
                ? { segmentIndex: msg.segmentIndex, segmentCount: msg.segmentCount }
                : undefined);
              break;
            case "checkpoint": {
              const segment = wireToSegment(msg.segment);
              checkpointChain = checkpointChain.then(async () => {
                try {
                  await options?.onCheckpoint?.(segment);
                  h.worker.postMessage({
                    type: "checkpoint-ack", jobId, segmentIndex: segment.segmentIndex,
                  });
                } catch (err) {
                  h.worker.postMessage({
                    type: "checkpoint-ack", jobId, segmentIndex: segment.segmentIndex,
                    error: err instanceof Error ? err.message : String(err),
                  });
                }
              });
              break;
            }
            case "done":
              finish(() => resolve(msg.stems.map((s) => ({
                name: s.name, pcm16: new Int16Array(s.pcm), sampleRate: s.sampleRate,
              }))));
              break;
            case "cancelled":
              finish(() => reject(new Error("Separation cancelled.")));
              break;
            case "error":
              finish(() => reject(new Error(msg.message)));
              break;
          }
        };
        h.jobHandler = handler;
        h.jobError = onWorkerError;
        signal?.addEventListener("abort", onAbort, { once: true });
        armWatchdog();
        h.worker.postMessage({
          type: "separate", jobId, model: this.model, sampleRate,
          pcm: pcmCopy.buffer as ArrayBuffer,
          heaviness: options?.heaviness, perf: options?.perf,
          resumeSegments, modelBytes,
        }, transfer);
      });
    } finally {
      h.busy = false;
    }
  }

  async dispose(): Promise<void> {
    // Sessions are released per job inside the worker; keep it warm.
    try { this.h.worker.postMessage({ type: "dispose" }); } catch { /* dead worker */ }
  }
}

function defaultWorkerFactory(): WorkerLike {
  if (typeof Worker === "undefined") throw new Error("Web Workers are not available in this browser");
  return new Worker(
    new URL("./separation.worker.ts", import.meta.url),
    { type: "module" },
  ) as unknown as WorkerLike;
}

/**
 * Worker engine when possible, in-process engine otherwise (honest
 * fallback via onFallback). Same SeparationEngine contract either way.
 */
export async function createSeparationEngine(
  model: AudioModel,
  store: ModelStore,
  opts: WorkerClientOptions = {},
): Promise<TransportEngine> {
  try {
    const h = host ?? spawnHost(opts.workerFactory ?? defaultWorkerFactory, opts.readyTimeoutMs ?? 15_000);
    const capabilities = await h.ready;
    return new WorkerSeparationEngine(model, store, h, capabilities, opts);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    opts.onFallback?.(reason);
    const factory = model.engine ? ENGINE_FACTORIES[model.engine] : undefined;
    if (!factory) throw new Error(`${model.name}: no engine for "${model.engine ?? ""}".`);
    const engine = await factory(model, store);
    return Object.assign(engine, { transport: "main" as const });
  }
}
