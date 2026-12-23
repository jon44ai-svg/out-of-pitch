import type { AudioModel } from "../types";
import type { EngineFactory } from "./engine";
import { createMdxEngine } from "./mdx";
import { createSpleeterEngine } from "./spleeter";
import { createScnetEngine } from "./scnet";

/** Engine key (catalog CSV `engine` column) -> factory. Add new models here. */
export const ENGINE_FACTORIES: Record<string, EngineFactory> = {
  spleeter: createSpleeterEngine,
  mdx: createMdxEngine,
  scnet: createScnetEngine,
};

/** Runnable in this browser (worker/main thread) right now. */
export function isRunnable(engineKey: string | undefined): boolean {
  return !!engineKey && engineKey in ENGINE_FACTORIES;
}

/**
 * Roadmap #3a quality tier: runnable only on the companion (HTDemucs via
 * audio-separator). Selectable in the picker and Separate-enabled, but
 * there is no local engine to fall back to -- the companion is required.
 */
export function isCompanionModel(model: Pick<AudioModel, "runtime" | "engine">): boolean {
  return model.runtime === "companion" && model.engine === "companion";
}

/** Selectable for separation today: browser engine or companion quality. */
export function isSelectableSeparation(model: AudioModel): boolean {
  return isRunnable(model.engine) || isCompanionModel(model);
}
