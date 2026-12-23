import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PERF_CONFIG, clampPerfValue, loadPerfConfig, resolvePerfConfig,
} from "../src/runtime/perfConfig";
import { formatSeparationProgress, startProgressHeartbeat } from "../src/ui/separationStatus";
import {
  deserializeSegment, serializeSegment, type SegmentCheckpoint,
} from "../src/storage/checkpoint";
import { copyLogs, shareLogs } from "../src/ui/logExport";
import { SegmentedEngine } from "../src/engines/engine";
import { scnetStepFraction } from "../src/engines/scnet";

describe("perf config (perf.json + overrides)", () => {
  it("public/perf.json matches built-in defaults", () => {
    const file = JSON.parse(readFileSync(new URL("../public/perf.json", import.meta.url), "utf8"));
    expect(resolvePerfConfig(file)).toEqual(DEFAULT_PERF_CONFIG);
  });

  it("Settings overrides win over file, values are clamped", () => {
    const resolved = resolvePerfConfig(
      { eco: { dutyCycleMs: 50 } },
      { eco: { dutyCycleMs: 99999, threads: 0, stepFraction: 2 } },
    );
    expect(resolved.eco.dutyCycleMs).toBe(1000);
    expect(resolved.eco.threads).toBe(1);
    expect(resolved.eco.stepFraction).toBe(1);
    expect(clampPerfValue("threads", "nope")).toBeNull();
  });

  it("loadPerfConfig falls back to defaults when fetch fails", async () => {
    const failing = vi.fn(async () => { throw new Error("offline"); });
    await expect(loadPerfConfig(undefined, failing as never)).resolves.toEqual(DEFAULT_PERF_CONFIG);
  });

  it("SCNet step fraction reads resolved config, not hardcoded heaviness", () => {
    expect(scnetStepFraction("eco")).toBe(0.5);
    expect(scnetStepFraction("eco", { ...DEFAULT_PERF_CONFIG.eco, stepFraction: 0.1 })).toBe(0.1);
  });
});

describe("progress heartbeat", () => {
  it("formats %, segment x/y, elapsed and ETA", () => {
    const text = formatSeparationProgress({
      label: "Separating", fraction: 0.25, elapsedSec: 60, segmentIndex: 2, segmentCount: 8,
      etaSec: 180,
    });
    expect(text).toBe("Separating · 25% · segment 2/8 · 1m 00s elapsed · ~3m 00s left");
    expect(formatSeparationProgress({ label: "Companion", fraction: null, elapsedSec: 5 }))
      .toBe("Companion · 5s elapsed");
    // Bug #8: no finished segment yet -> say so, never invent an ETA
    // from elapsed/fraction (which inflated ~39x per second at 2.5%).
    expect(formatSeparationProgress({
      label: "Separating", fraction: 0, elapsedSec: 90, segmentIndex: 0, segmentCount: 40,
      etaSec: null,
    })).toBe("Separating · 0% · segment 0/40 · 1m 30s elapsed · estimating time left…");
  });

  it("ticks every second even with no engine callbacks", () => {
    vi.useFakeTimers();
    let elapsed = 0;
    const seen: string[] = [];
    const stop = startProgressHeartbeat(
      () => ({ label: "Separating", fraction: 0.1, elapsedSec: elapsed }),
      (s) => seen.push(s),
    );
    elapsed = 1; vi.advanceTimersByTime(1000);
    elapsed = 2; vi.advanceTimersByTime(1000);
    stop();
    vi.advanceTimersByTime(5000);
    expect(seen).toHaveLength(3);
    expect(seen[2]).toContain("2s elapsed");
    vi.useRealTimers();
  });
});

describe("checkpoint segment serialization", () => {
  it("round-trips stems (int16) and weights", () => {
    const seg: SegmentCheckpoint = {
      segmentIndex: 3, segmentCount: 9, startFrame: -100,
      weights: new Float32Array([0, 0.5, 1, 2.25]),
      stems: [
        { name: "vocals", pcm: new Float32Array([0.5, -0.5, 2, -2, 0, 0.1, -0.1, 0]) },
        { name: "drums", pcm: new Float32Array(8) },
      ],
    };
    const back = deserializeSegment(serializeSegment(seg));
    expect(back.segmentIndex).toBe(3);
    expect(back.startFrame).toBe(-100);
    expect([...back.weights]).toEqual([0, 0.5, 1, 2.25]);
    expect(back.stems[0].pcm[2]).toBeCloseTo(2, 3);
    expect(back.stems[0].pcm[0]).toBeCloseTo(0.5, 3);
  });
});

class FakeEngine extends SegmentedEngine {
  readonly modelId = "fake";
  protected readonly segmentSamples = 44100 * 2;
  calls = 0;
  protected async separateSegment(segment: Float32Array) {
    this.calls++;
    return new Map([["vocals", segment.map((v) => v / 2)]]);
  }
  async dispose(): Promise<void> { /* noop */ }
}

describe("segmented checkpoint + resume", () => {
  it("checkpoints each segment and resume skips finished inference", async () => {
    const pcm = new Float32Array(44100 * 5 * 2).fill(0.4);
    const checkpoints: SegmentCheckpoint[] = [];
    const first = new FakeEngine();
    const full = await first.separate(pcm, 44100, () => undefined, undefined, {
      heaviness: "balanced",
      onCheckpoint: (seg) => { checkpoints.push(seg); },
    });
    expect(checkpoints.length).toBeGreaterThan(2);
    expect(checkpoints[0].segmentCount).toBe(checkpoints.length);

    const resumed = new FakeEngine();
    const detail: unknown[] = [];
    const stems = await resumed.separate(pcm, 44100,
      (_f, d) => detail.push(d), undefined, {
        heaviness: "balanced",
        resumeSegments: checkpoints.slice(0, 2),
      });
    expect(resumed.calls).toBe(checkpoints.length - 2);
    expect(detail[0]).toEqual({ segmentIndex: 2, segmentCount: checkpoints.length });
    // Resumed result matches the uninterrupted run.
    for (let i = 0; i < pcm.length; i += 997) {
      expect(stems[0].pcm[i]).toBeCloseTo(full[0].pcm[i], 5);
    }
  });
});

describe("log export fallbacks", () => {
  it("shares a File when canShare allows", async () => {
    const share = vi.fn(async (_data: { files?: File[] }) => undefined);
    const status = await shareLogs("hello", { share, canShare: () => true });
    expect(status).toContain("shared as a file");
    expect(share.mock.calls[0]?.[0].files?.[0]?.name).toBe("out-of-pitch-logs.txt");
  });

  it("reports honestly when share/clipboard are unavailable", async () => {
    expect(await shareLogs("x", {})).toContain("not available");
    const doc = {
      createElement: () => ({ style: {}, select: () => undefined, remove: () => undefined }),
      body: { append: () => undefined },
      execCommand: () => false,
    };
    expect(await copyLogs("x", {}, doc as never)).toContain("manually");
  });

  it("copies via clipboard API when present", async () => {
    const writeText = vi.fn(async () => undefined);
    expect(await copyLogs("logs", { clipboard: { writeText } })).toContain("copied");
    expect(writeText).toHaveBeenCalledWith("logs");
  });
});
