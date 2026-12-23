/**
 * Runtime capability detection: decides WebGPU vs WASM inference and
 * explains the choice in Settings. Pure function over a navigator-like
 * object so it is unit-testable outside a browser.
 */

export interface Capabilities {
  webgpu: boolean;
  wasmThreads: number;
  crossOriginIsolated: boolean;
  opfs: boolean;
  cores: number;
  /** Execution providers to try, best first. */
  providers: string[];
  summary: string;
}

interface NavigatorLike {
  gpu?: unknown;
  hardwareConcurrency?: number;
  storage?: { getDirectory?: unknown };
}

export function detectCapabilities(
  nav: NavigatorLike,
  crossOriginIsolated = false,
): Capabilities {
  const cores = nav.hardwareConcurrency || 2;
  const webgpu = !!nav.gpu;
  // WASM multithreading needs SharedArrayBuffer => cross-origin isolation.
  // GitHub Pages cannot set COOP/COEP headers, so expect 1 thread there
  // unless a coi-serviceworker shim is added; WebGPU is unaffected.
  const wasmThreads = crossOriginIsolated ? Math.min(4, cores) : 1;
  const providers = webgpu ? ["webgpu", "wasm"] : ["wasm"];
  const summary = webgpu
    ? `WebGPU available — separation runs on GPU, WASM (${wasmThreads} thread${wasmThreads > 1 ? "s" : ""}) fallback.`
    : `No WebGPU — separation runs on WASM CPU (${wasmThreads} thread${wasmThreads > 1 ? "s" : ""}). Expect Spleeter to be usable, MDX slow.`;
  return {
    webgpu,
    wasmThreads,
    crossOriginIsolated,
    opfs: typeof nav.storage?.getDirectory === "function",
    cores,
    providers,
    summary,
  };
}

export function currentCapabilities(): Capabilities {
  return detectCapabilities(navigator, globalThis.crossOriginIsolated ?? false);
}
