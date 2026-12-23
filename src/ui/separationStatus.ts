import type { OrtCacheState } from "../engines/ort";

/**
 * Status shown while ONNX Runtime + the (already downloaded) model load,
 * before the first progress callback. Only a verified cache miss may say
 * "first run" / "downloading" — returning users must not be told their
 * cached runtime is being downloaded again.
 */
export function separationLoadStatus(
  state: OrtCacheState,
  title: string,
  modelName: string,
): string {
  switch (state) {
    case "download":
      return `Downloading ONNX Runtime (first run)… then separating "${title}" with ${modelName}.`;
    case "cached":
    case "loaded":
      return `Loading cached ${modelName}…`;
    case "unknown":
      return `Loading ONNX Runtime and ${modelName}…`;
  }
}
