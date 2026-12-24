/**
 * ONNX Runtime Web loader. Loaded from CDN on first use (keeps the PWA shell
 * small; the service worker runtime-caches it for offline use). WebGPU when
 * available, WASM otherwise.
 */

// Minimal structural typing for the CDN module (avoids bundling its types).
export interface OrtTensor {
  data: Float32Array;
  dims: number[];
}
export interface OrtSession {
  inputNames: string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release(): Promise<void>;
}
interface OrtModule {
  InferenceSession: {
    create(model: ArrayBuffer, options: Record<string, unknown>): Promise<OrtSession>;
  };
  Tensor: new (type: string, data: Float32Array, dims: number[]) => OrtTensor;
  env: { wasm: { numThreads: number } };
}

import { currentCapabilities } from "../runtime/capabilities";

const ORT_CDN = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.webgpu.min.mjs";

let ortPromise: Promise<OrtModule> | null = null;
let ortLoaded = false;
let requestedThreads: number | null = null;

/**
 * Perf-mode thread request (perf.json/Settings). Effective threads are
 * capped by browser capability (1 without cross-origin isolation, else
 * min(4, cores)); returns the effective count so UI can say so honestly.
 */
export function configureOrtThreads(requested: number): number {
  requestedThreads = Math.max(1, Math.round(requested));
  const effective = Math.min(requestedThreads, currentCapabilities().wasmThreads);
  if (ortLoaded && ortPromise) {
    void ortPromise.then((ort) => { ort.env.wasm.numThreads = effective; }).catch(() => undefined);
  }
  return effective;
}

/**
 * Whether starting separation will download ONNX Runtime or reuse it.
 * "loaded": already imported this session. "cached": the service worker
 * runtime-cached the pinned CDN module on a previous run. "download":
 * Cache Storage is available and has no copy — a real first run.
 * "unknown": no Cache Storage to ask (status text must not claim either).
 */
export type OrtCacheState = "loaded" | "cached" | "download" | "unknown";

export async function ortCacheState(
  cacheStorage: Pick<CacheStorage, "match"> | undefined = globalThis.caches,
): Promise<OrtCacheState> {
  if (ortLoaded) return "loaded";
  if (!cacheStorage?.match) return "unknown";
  try {
    return (await cacheStorage.match(ORT_CDN)) ? "cached" : "download";
  } catch {
    return "unknown";
  }
}

export function loadOrt(): Promise<OrtModule> {
  if (!ortPromise) {
    ortPromise = (async () => {
      const ort = (await import(/* @vite-ignore */ ORT_CDN)) as OrtModule;
      ort.env.wasm.numThreads = Math.min(
        requestedThreads ?? currentCapabilities().wasmThreads,
        currentCapabilities().wasmThreads,
      );
      ortLoaded = true;
      return ort;
    })().catch((err) => { ortPromise = null; throw err; });
  }
  return ortPromise;
}

/**
 * Speed bundle: which provider ACTUALLY ran. The requested list
 * ("webgpu,wasm") proved nothing -- Jon's log showed providers=webgpu,wasm
 * with wasmThreads=1 and ~10 min/song, consistent with silent WASM
 * fallback. createSession now tries WebGPU alone first and records the
 * outcome + failure reason; the UI logs and displays it.
 */
export interface ProviderInfo {
  actualProvider: "webgpu" | "wasm" | "native";
  webgpuError?: string;
  wasmThreads: number;
}

let lastProviderInfo: ProviderInfo | null = null;
let providerListener: ((info: ProviderInfo) => void) | null = null;

export function onProviderInfo(listener: ((info: ProviderInfo) => void) | null): void {
  providerListener = listener;
}
export function getLastProviderInfo(): ProviderInfo | null {
  return lastProviderInfo;
}
function recordProvider(info: ProviderInfo): void {
  lastProviderInfo = info;
  providerListener?.(info);
}

/** "WebGPU" / "WASM, 1 thread — companion is faster" for status lines. */
export function formatProviderLabel(info: ProviderInfo): string {
  if (info.actualProvider === "webgpu") return "WebGPU";
  if (info.actualProvider === "native") return `native, ${info.wasmThreads} threads`;
  const threads = `${info.wasmThreads} thread${info.wasmThreads === 1 ? "" : "s"}`;
  return info.wasmThreads === 1
    ? `WASM, ${threads} — companion is faster`
    : `WASM, ${threads}`;
}

export async function createSession(modelBytes: ArrayBuffer): Promise<OrtSession> {
  // Serialized with inference (see runSerialized): creating a WebGPU session
  // while another run is in flight hits the same shared-provider collision.
  return runSerialized(async () => {
    const ort = await loadOrt();
    const caps = currentCapabilities();
    const wasmThreads = Math.min(requestedThreads ?? caps.wasmThreads, caps.wasmThreads);
    if (caps.providers.includes("webgpu")) {
      try {
        const session = await ort.InferenceSession.create(modelBytes, {
          executionProviders: ["webgpu"],
          graphOptimizationLevel: "all",
        });
        recordProvider({ actualProvider: "webgpu", wasmThreads });
        console.info("[out-of-pitch] ORT actual provider: webgpu");
        return session;
      } catch (err) {
        const webgpuError = err instanceof Error ? err.message : String(err);
        console.warn(`[out-of-pitch] WebGPU session failed (${webgpuError}), falling back to WASM`);
        const session = await ort.InferenceSession.create(modelBytes, {
          executionProviders: ["wasm"],
          graphOptimizationLevel: "all",
        });
        recordProvider({ actualProvider: "wasm", webgpuError, wasmThreads });
        return session;
      }
    }
    const session = await ort.InferenceSession.create(modelBytes, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    });
    recordProvider({ actualProvider: "wasm", wasmThreads });
    return session;
  });
}

/**
 * Bug #5 ("Separation failed: Session already started"): ONNX Runtime Web
 * rejects a second session.run() while one is already in flight — and the
 * WebGPU provider is shared, so even runs on *different* sessions (a second
 * tap on Separate, or re-separating right after Cancel while the old
 * segment was still computing) collide. Inference is GPU-bound anyway, so
 * serialize every run through one queue; a queued run simply waits its
 * turn instead of failing. A rejected run must not poison the queue.
 */
let inferenceQueue: Promise<unknown> = Promise.resolve();

export function runSerialized<T>(task: () => Promise<T>): Promise<T> {
  const result = inferenceQueue.then(task, task);
  inferenceQueue = result.catch(() => undefined);
  return result;
}

export async function runModel(
  session: OrtSession,
  input: Float32Array,
  dims: number[],
): Promise<Float32Array> {
  return runSerialized(async () => {
    const ort = await loadOrt();
    const inputName = session.inputNames[0];
    const tensor = new ort.Tensor("float32", input, dims);
    const results = await session.run({ [inputName]: tensor });
    const output = Object.values(results)[0];
    return output.data;
  });
}
