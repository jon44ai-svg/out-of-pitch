import { describe, expect, it } from "vitest";
import { ortCacheState } from "../src/engines/ort";
import {
  SegmentEtaEstimator, formatClockDuration, separationLoadStatus,
} from "../src/ui/separationStatus";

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

/**
 * Bug #8 (v0.7.10): "The progress is slow and unpredictable" /
 * "I started running and time jumped so much". The heartbeat derived
 * ETA as elapsed/fraction - elapsed while fraction only changed per
 * finished segment, so at 1/40 segments the ETA grew ~39 s per real
 * second, then collapsed at the next segment.
 */
describe("SegmentEtaEstimator (bug #8)", () => {
  it("has no ETA until a segment finishes, then counts down 1:1", () => {
    const eta = new SegmentEtaEstimator();
    eta.begin(0, 40);
    expect(eta.etaSec(120)).toBeNull();
    eta.observe(1, 40, 60); // first segment took 60 s
    expect(eta.etaSec(60)).toBe(39 * 60);
    // Between segment callbacks the ETA only ever decreases, 1 s per
    // real second — the old formula would have added ~39 s/s here.
    expect(eta.etaSec(90)).toBe(39 * 60 - 30);
    expect(eta.etaSec(119)).toBe(39 * 60 - 59);
  });

  it("floors an overrunning segment instead of pinning ETA at zero", () => {
    const eta = new SegmentEtaEstimator();
    eta.begin(0, 4);
    eta.observe(1, 4, 60);
    eta.observe(2, 4, 120);
    // Third segment runs 10x long: ETA holds at the floor for the
    // remaining segments, never grows, never hits zero early.
    const floor = 60 + 6;
    expect(eta.etaSec(120 + 600)).toBe(floor);
    expect(eta.etaSec(120 + 1200)).toBe(floor);
  });

  it("median segment cost resists one slow segment whipsawing the ETA", () => {
    const eta = new SegmentEtaEstimator();
    eta.begin(0, 10);
    eta.observe(1, 10, 60);
    eta.observe(2, 10, 120);
    eta.observe(3, 10, 180);
    eta.observe(4, 10, 480); // one 300 s segment
    // Median of [60,60,60,300] is 60: ETA for 6 remaining stays 360,
    // where a mean would have jumped it to 720.
    expect(eta.etaSec(480)).toBe(6 * 60);
  });

  it("display fraction creeps through the current segment, capped", () => {
    const eta = new SegmentEtaEstimator();
    eta.begin(0, 4);
    expect(eta.displayFraction(30)).toBe(0);
    eta.observe(1, 4, 60);
    expect(eta.displayFraction(60)).toBeCloseTo(0.25);
    expect(eta.displayFraction(90)).toBeCloseTo(0.375);
    expect(eta.displayFraction(60 + 600)).toBeCloseTo((1 + 0.95) / 4);
    eta.observe(4, 4, 240);
    expect(eta.displayFraction(240)).toBe(1);
    expect(eta.etaSec(240)).toBe(0);
  });

  it("resume baseline: replayed segments are not instant segments", () => {
    const eta = new SegmentEtaEstimator();
    eta.begin(20, 40);
    eta.observe(20, 40, 0); // resume replay callback
    expect(eta.etaSec(30)).toBeNull();
    expect(eta.displayFraction(30)).toBeCloseTo(0.5);
    eta.observe(21, 40, 60);
    expect(eta.etaSec(60)).toBe(19 * 60);
  });
});

describe("formatClockDuration", () => {
  it("renders human durations, not raw seconds", () => {
    expect(formatClockDuration(45)).toBe("45s");
    expect(formatClockDuration(185)).toBe("3m 05s");
    expect(formatClockDuration(3720)).toBe("1h 02m");
    expect(formatClockDuration(-5)).toBe("0s");
  });
});
