import { describe, expect, it } from "vitest";
import { ortCacheState } from "../src/engines/ort";
import { separationLoadStatus } from "../src/ui/separationStatus";

/**
 * Regression: separation status always said "(first run also downloads
 * ONNX Runtime)", even for returning users with the runtime cached.
 * The app must know: only a verified Cache Storage miss is a first run.
 */
describe("ortCacheState", () => {
  it("reports download only when Cache Storage has no ORT copy", async () => {
    const caches = { match: async () => undefined };
    await expect(ortCacheState(caches)).resolves.toBe("download");
  });

  it("reports cached when the service worker stored ORT", async () => {
    const caches = { match: async () => new Response("ort") };
    await expect(ortCacheState(caches)).resolves.toBe("cached");
  });

  it("reports unknown without Cache Storage or on error", async () => {
    await expect(ortCacheState(undefined)).resolves.toBe("unknown");
    const caches = { match: async () => { throw new Error("denied"); } };
    await expect(ortCacheState(caches)).resolves.toBe("unknown");
  });
});

describe("separationLoadStatus", () => {
  const title = "Song";
  const model = "Spleeter 4-stem (fp16)";

  it("claims first-run download only on a verified cache miss", () => {
    expect(separationLoadStatus("download", title, model)).toBe(
      'Downloading ONNX Runtime (first run)… then separating "Song" with Spleeter 4-stem (fp16).',
    );
  });

  it("says loading cached model for cached/loaded runtime", () => {
    for (const state of ["cached", "loaded"] as const) {
      const status = separationLoadStatus(state, title, model);
      expect(status).toBe("Loading cached Spleeter 4-stem (fp16)…");
      expect(status).not.toContain("first run");
      expect(status).not.toContain("Downloading");
    }
  });

  it("does not claim either way when cache state is unknown", () => {
    const status = separationLoadStatus("unknown", title, model);
    expect(status).toBe("Loading ONNX Runtime and Spleeter 4-stem (fp16)…");
    expect(status).not.toContain("first run");
  });
});
