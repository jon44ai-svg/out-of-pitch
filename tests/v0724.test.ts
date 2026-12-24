import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseModelCsv } from "../src/catalog/csv";
import { isCompanionModel } from "../src/engines/registry";
import {
  CompanionJobCancelledError, formatCompanionJob, JobApiUnsupportedError,
  separateViaCompanionJob, type CompanionJob,
} from "../src/youtube/companion";

/**
 * Roadmap #3b (v0.7.24): companion job API (progress/cancel/queue/TTL)
 * + Mel-Band RoFormer Kim via companion only. Mel-Band itself cannot
 * run on the VM (913 MB fp32 torch) -- allowlist/args/catalog only;
 * job lifecycle is exercised with a fake audio-separator (fast + long).
 */
// @ts-expect-error companion server is plain .mjs without types
import * as server from "../companion/server.mjs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("Mel-Band Kim allowlist + catalog (#3b)", () => {
  it("allowlisted MIT Kim checkpoint, overlap by heaviness, unwa FT rejected", () => {
    expect(server.isAudioSeparatorModelFile("vocals_mel_band_roformer.ckpt")).toBe(true);
    expect(server.isAudioSeparatorModelFile("mel_band_roformer_kim_ft_unwa.ckpt")).toBe(false);
    const eco = server.audioSeparatorArgs(
      "vocals_mel_band_roformer.ckpt", "eco", "/m", "/o", "/o/input.wav");
    expect(eco[eco.indexOf("--mdxc_overlap") + 1]).toBe("2");
    const max = server.audioSeparatorArgs(
      "vocals_mel_band_roformer.ckpt", "max", "/m", "/o", "/o/input.wav");
    expect(max[max.indexOf("--mdxc_overlap") + 1]).toBe("8");
    const spec = server.AUDIO_SEPARATOR_MODELS["vocals_mel_band_roformer.ckpt"];
    expect(spec.quality).toBe(true);
    expect(spec.stems).toEqual(["vocals", "accompaniment"]);
    expect(spec.downloadNote).toContain("913 MB");
  });

  it("catalog row is companion quality with size/license/warning", () => {
    const models = parseModelCsv(read("public/models.csv")).models;
    const mel = models.find((m) => m.id === "mel-band-roformer")!;
    expect(isCompanionModel(mel)).toBe(true);
    expect(mel.license).toBe("MIT");
    expect(mel.files?.[0]?.name).toBe("vocals_mel_band_roformer.ckpt");
    expect(mel.description).toContain("913 MB");
    expect(mel.description).toContain("10-15 min");
  });
});

describe("job progress parsing + honest ETA", () => {
  it("parses tqdm percent, download and loading stages", () => {
    expect(server.parseChildProgress(" 45%|████▌     | 9/20 [01:23<01:40]"))
      .toEqual({ percent: 45, stage: "separating" });
    expect(server.parseChildProgress("Downloading model... 12%|█ | 1/8"))
      .toEqual({ percent: 12, stage: "downloading-model" });
    expect(server.parseChildProgress("Loading model vocals_mel_band_roformer.ckpt"))
      .toEqual({ percent: null, stage: "loading-model" });
    expect(server.parseChildProgress("some unrelated log line")).toBeNull();
  });

  it("ETA only from real percent", () => {
    expect(server.jobEtaSec(50, 60)).toBe(60);
    expect(server.jobEtaSec(null, 60)).toBeNull();
    expect(server.jobEtaSec(0, 60)).toBeNull();
    expect(server.jobEtaSec(100, 60)).toBeNull();
  });

  it("formatCompanionJob: queue, percent, unknown ETA, warning", () => {
    const base: CompanionJob = {
      id: "x", model: "m", heaviness: "eco", status: "queued", stage: "queued",
      percent: null, elapsedSec: 0, etaSec: null, queuePosition: 2,
      warning: null, error: null,
    };
    expect(formatCompanionJob(base, "Mel-Band")).toContain("queue position 2");
    const running = { ...base, status: "running" as const, stage: "separating",
      percent: null, elapsedSec: 90, queuePosition: 0 };
    expect(formatCompanionJob(running, "Mel-Band")).toContain("time left unknown");
    const withPct = { ...running, percent: 40, etaSec: 135 };
    expect(formatCompanionJob(withPct, "Mel-Band")).toContain("40%");
    expect(formatCompanionJob(withPct, "Mel-Band")).toContain("~135s left");
  });
});

describe("PWA job client", () => {
  const job = (patch: Partial<CompanionJob>): CompanionJob => ({
    id: "job-1", model: "htdemucs.yaml", heaviness: "eco", status: "running",
    stage: "separating", percent: 10, elapsedSec: 5, etaSec: 45,
    queuePosition: 0, warning: null, error: null, ...patch,
  });
  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });

  it("polls to done and returns stems", async () => {
    const calls: string[] = [];
    let polls = 0;
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (url.includes("/jobs?")) return jsonRes(job({ status: "queued" }), 202);
      if (url.endsWith("/result")) {
        return jsonRes({ stems: [{ name: "vocals", wavBase64: btoa("RIFF") }] });
      }
      polls++;
      return jsonRes(job(polls < 2 ? {} : { status: "done", percent: 100 }));
    }) as typeof fetch;
    const seen: string[] = [];
    const { stems } = await separateViaCompanionJob(
      "http://localhost:8787", new Blob(["x"]), "htdemucs.yaml", "eco",
      { fetchImpl, sleep: async () => {}, onProgress: (j) => seen.push(j.status) });
    expect(stems.map((s) => s.name)).toEqual(["vocals"]);
    expect(seen).toContain("done");
  });

  it("404 on create = old companion, caller falls back to sync", async () => {
    const fetchImpl = (async () => jsonRes({ error: "Not found" }, 404)) as typeof fetch;
    await expect(separateViaCompanionJob(
      "http://localhost:8787", new Blob(["x"]), "htdemucs.yaml", "eco",
      { fetchImpl, sleep: async () => {} })).rejects.toBeInstanceOf(JobApiUnsupportedError);
  });

  it("abort posts cancel to the companion", async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (url.includes("/jobs?")) return jsonRes(job({}), 202);
      if (url.endsWith("/cancel")) return jsonRes(job({ status: "cancelled" }));
      return jsonRes(job({}));
    }) as typeof fetch;
    controller.abort();
    await expect(separateViaCompanionJob(
      "http://localhost:8787", new Blob(["x"]), "htdemucs.yaml", "eco",
      { fetchImpl, sleep: async () => {}, signal: controller.signal }))
      .rejects.toBeInstanceOf(CompanionJobCancelledError);
    expect(calls.some((u) => u.endsWith("/jobs/job-1/cancel"))).toBe(true);
  });
});

describe("companion job API e2e (fake audio-separator)", () => {
  it("fast job completes with stems; long job cancels; queue is honest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oop-jobs-"));
    const fake = join(dir, "audio-separator");
    // htdemucs = fast with tqdm progress; mel-band = long (cancel target).
    writeFileSync(fake, `#!/usr/bin/env node
const fs = require("node:fs"); const path = require("node:path");
const model = process.argv[process.argv.indexOf("--model_filename") + 1];
const out = process.argv[process.argv.indexOf("--output_dir") + 1];
if (model.includes("mel_band")) {
  console.error(" 10%|█         | 1/10 [00:05<00:45]");
  setTimeout(() => {}, 60_000);
} else {
  console.error(" 50%|█████     | 1/2 [00:01<00:01]");
  for (const stem of ["Vocals", "Other"])
    fs.writeFileSync(path.join(out, "input_(" + stem + ").wav"), "RIFF" + stem);
}
`);
    chmodSync(fake, 0o755);
    const port = 18790;
    const proc: ChildProcess = spawn("node", ["companion/server.mjs"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, PORT: String(port), OOP_AUDIO_SEPARATOR: fake, OOP_MODEL_DIR: dir },
      stdio: "ignore",
    });
    const base = `http://127.0.0.1:${port}`;
    const post = (model: string) => fetch(`${base}/jobs?model=${model}&heaviness=eco`, {
      method: "POST", body: new Uint8Array([82, 73, 70, 70]),
      headers: { "Content-Type": "audio/wav" },
    });
    try {
      for (let i = 0; i < 50; i++) {
        try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 100));
      }
      const caps = await (await fetch(`${base}/capabilities`)).json();
      expect(caps.jobs).toBe(true);
      expect(caps.memory.totalBytes).toBeGreaterThan(0);

      // Long job first (occupies the single heavy slot), fast job queues.
      const long = await (await post("vocals_mel_band_roformer.ckpt")).json();
      expect(long.id).toBeTruthy();
      const queued = await (await post("htdemucs.yaml")).json();
      expect(queued.status).toBe("queued");
      expect(queued.queuePosition).toBe(1);

      // Result before done -> 409, unknown job -> 404, bad model -> 501.
      expect((await fetch(`${base}/jobs/${queued.id}/result`)).status).toBe(409);
      expect((await fetch(`${base}/jobs/nope`)).status).toBe(404);
      expect((await post("evil.ckpt")).status).toBe(501);

      // Cancel the long job: status flips and the queued job then runs.
      const cancelled = await (await fetch(`${base}/jobs/${long.id}/cancel`,
        { method: "POST" })).json();
      expect(cancelled.status).toBe("cancelled");

      let status = "";
      for (let i = 0; i < 100 && status !== "done"; i++) {
        const job = await (await fetch(`${base}/jobs/${queued.id}`)).json();
        status = job.status;
        if (status !== "done") await new Promise((r) => setTimeout(r, 100));
      }
      expect(status).toBe("done");
      const result = await (await fetch(`${base}/jobs/${queued.id}/result`)).json();
      // HTDemucs spec order; fake wrote Vocals+Other only.
      expect(result.stems.map((s: { name: string }) => s.name)).toEqual(["other", "vocals"]);
      const longAfter = await (await fetch(`${base}/jobs/${long.id}`)).json();
      expect(longAfter.status).toBe("cancelled");
    } finally {
      proc.kill();
    }
  }, 60_000);
});
