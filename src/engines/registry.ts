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

export function isRunnable(engineKey: string | undefined): boolean {
  return !!engineKey && engineKey in ENGINE_FACTORIES;
}
