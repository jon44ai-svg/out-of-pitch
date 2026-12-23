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

export function loadOrt(): Promise<OrtModule> {
  if (!ortPromise) {
    ortPromise = (async () => {
      const ort = (await import(/* @vite-ignore */ ORT_CDN)) as OrtModule;
      ort.env.wasm.numThreads = currentCapabilities().wasmThreads;
      return ort;
    })();
  }
  return ortPromise;
}

export async function createSession(modelBytes: ArrayBuffer): Promise<OrtSession> {
  const ort = await loadOrt();
  const providers = currentCapabilities().providers;
  try {
    return await ort.InferenceSession.create(modelBytes, { executionProviders: providers });
  } catch {
    return ort.InferenceSession.create(modelBytes, { executionProviders: ["wasm"] });
  }
}

export async function runModel(
  session: OrtSession,
  input: Float32Array,
  dims: number[],
): Promise<Float32Array> {
  const ort = await loadOrt();
  const inputName = session.inputNames[0];
  const tensor = new ort.Tensor("float32", input, dims);
  const results = await session.run({ [inputName]: tensor });
  const output = Object.values(results)[0];
  return output.data;
}
