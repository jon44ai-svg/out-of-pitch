/**
 * Configurable performance modes (Jon 2026-12-23): defaults ship in
 * public/perf.json so they can be edited without a code change; Settings
 * numeric overrides persist per mode and win over the file. Engines read
 * the resolved PerfModeConfig, never hardcoded heaviness branches.
 *
 * Field use: overlapFraction = segmented engines' crossfade overlap
 * (fraction of the 1 s default); stepFraction = SCNet segment step
 * (fraction of the 11 s segment; smaller = more overlap = slower/better);
 * dutyCycleMs = yield sleep between segments (phone stays usable);
 * threads = requested ORT WASM threads (capped by browser capability:
 * 1 without cross-origin isolation).
 */
export type PerfMode = "eco" | "balanced" | "max";

export interface PerfModeConfig {
  overlapFraction: number;
  stepFraction: number;
  dutyCycleMs: number;
  threads: number;
}

export type PerfConfig = Record<PerfMode, PerfModeConfig>;
export type PerfOverrides = Partial<Record<PerfMode, Partial<PerfModeConfig>>>;

export const PERF_MODES: PerfMode[] = ["eco", "balanced", "max"];
export const PERF_FIELDS: (keyof PerfModeConfig)[] = [
  "overlapFraction", "stepFraction", "dutyCycleMs", "threads",
];

/** Matches pre-config behaviour exactly; perf.json ships the same values. */
export const DEFAULT_PERF_CONFIG: PerfConfig = {
  eco: { overlapFraction: 0.5, stepFraction: 0.5, dutyCycleMs: 30, threads: 1 },
  balanced: { overlapFraction: 1, stepFraction: 0.25, dutyCycleMs: 0, threads: 4 },
  max: { overlapFraction: 1, stepFraction: 0.25, dutyCycleMs: 0, threads: 8 },
};

const RANGES: Record<keyof PerfModeConfig, [number, number]> = {
  overlapFraction: [0, 1],
  stepFraction: [0.05, 1],
  dutyCycleMs: [0, 1000],
  threads: [1, 16],
};

export function clampPerfValue(field: keyof PerfModeConfig, value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  const [min, max] = RANGES[field];
  const clamped = Math.min(max, Math.max(min, n));
  return field === "threads" || field === "dutyCycleMs" ? Math.round(clamped) : clamped;
}

/** Validate untrusted JSON (perf.json / imported settings) field by field. */
export function sanitizePerfOverrides(raw: unknown): PerfOverrides {
  const out: PerfOverrides = {};
  if (!raw || typeof raw !== "object") return out;
  for (const mode of PERF_MODES) {
    const entry = (raw as Record<string, unknown>)[mode];
    if (!entry || typeof entry !== "object") continue;
    const clean: Partial<PerfModeConfig> = {};
    for (const field of PERF_FIELDS) {
      const value = clampPerfValue(field, (entry as Record<string, unknown>)[field]);
      if (value !== null) clean[field] = value;
    }
    if (Object.keys(clean).length) out[mode] = clean;
  }
  return out;
}

/** Defaults <- perf.json <- Settings overrides. */
export function resolvePerfConfig(file: unknown, overrides?: PerfOverrides): PerfConfig {
  const fromFile = sanitizePerfOverrides(file);
  const fromSettings = sanitizePerfOverrides(overrides);
  const resolved = {} as PerfConfig;
  for (const mode of PERF_MODES) {
    resolved[mode] = {
      ...DEFAULT_PERF_CONFIG[mode], ...fromFile[mode], ...fromSettings[mode],
    };
  }
  return resolved;
}

/** Fetch public/perf.json; any failure falls back to built-in defaults. */
export async function loadPerfConfig(
  overrides?: PerfOverrides,
  fetchImpl: typeof fetch = fetch,
  url = `${import.meta.env?.BASE_URL ?? "/"}perf.json`,
): Promise<PerfConfig> {
  try {
    const response = await fetchImpl(url);
    if (!response.ok) return resolvePerfConfig(null, overrides);
    return resolvePerfConfig(await response.json(), overrides);
  } catch {
    return resolvePerfConfig(null, overrides);
  }
}
