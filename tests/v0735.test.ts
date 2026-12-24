import { describe, expect, it } from "vitest";
import { encodeMono16kWav } from "../src/audio/audio";
import { transcriptToLyrics } from "../src/audio/lyrics";
import {
  CompanionJobCancelledError, formatCompanionJob,
  transcribeViaCompanionJob, type CompanionJob,
} from "../src/youtube/companion";

/**
 * v0.7.35: companion Whisper lyrics transcription. Route verified
 * 2026-12-24: faster-whisper impossible in Termux (no CTranslate2
 * Android wheels), whisper.cpp has no Termux package; ONNX Whisper
 * (Xenova quantized base/tiny) runs on the companion's existing
 * onnxruntime+numpy. Real-graph smoke on the VM transcribed the
 * whisper.cpp JFK sample exactly with segment timestamps.
 */
// @ts-expect-error companion server is plain .mjs without types
import * as server from "../companion/server.mjs";

describe("Whisper allowlist (companion)", () => {
  it("base + tiny pinned by size/sha256, unknown models rejected", () => {
    expect(server.isWhisperModelId("whisper-base")).toBe(true);
    expect(server.isWhisperModelId("whisper-tiny")).toBe(true);
    expect(server.isWhisperModelId("whisper-large")).toBe(false);
    expect(server.isWhisperModelId("../../etc/passwd")).toBe(false);
    for (const spec of Object.values(server.WHISPER_MODELS) as
      { files: { name: string; sizeBytes: number; sha256: string }[] }[]) {
      expect(spec.files.map((f) => f.name)).toEqual([
        "encoder_model_quantized.onnx",
        "decoder_model_merged_quantized.onnx",
        "tokenizer.json",
      ]);
      for (const file of spec.files) {
        expect(file.sizeBytes).toBeGreaterThan(0);
        expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });

  it("language normalized to auto/en/he", () => {
    expect(server.normalizeWhisperLanguage("he")).toBe("he");
    expect(server.normalizeWhisperLanguage("en")).toBe("en");
    expect(server.normalizeWhisperLanguage("xx")).toBe("auto");
    expect(server.normalizeWhisperLanguage(undefined)).toBe("auto");
  });

  it("parses whisper progress/result lines, ignores noise", () => {
    expect(server.parseWhisperLine(
      'progress {"stage":"transcribing","window":2,"windows":8,"percent":25}'))
      .toEqual({ kind: "progress",
        data: { stage: "transcribing", window: 2, windows: 8, percent: 25 } });
    expect(server.parseWhisperLine(
      'result {"segments":[],"language":"he"}')?.kind).toBe("result");
    expect(server.parseWhisperLine("some ORT warning")).toBeNull();
    expect(server.parseWhisperLine("progress not-json")).toBeNull();
  });

  it("transcribe job carries type + language in status", () => {
    const job = server.createJob("whisper-base", "eco", Buffer.from("wav"), {
      type: "transcribe", language: "he",
    });
    const status = server.jobStatus(job);
    expect(status.type).toBe("transcribe");
    expect(status.language).toBe("he");
    server.cancelJob(job.id);
    expect(server.jobStatus(job).status).toBe("cancelled");
  });
});

describe("transcript segments -> karaoke lyrics", () => {
  const meta = { title: "Song", language: "he",
    model: "Whisper base", durationSec: 240 };

  it("maps segments to sorted lines + plain text, source whisper", () => {
    const lyrics = transcriptToLyrics([
      { startSec: 12.5, endSec: 15, text: "  שלום   עולם " },
      { startSec: 5, endSec: 8, text: "first line" },
      { startSec: 20, endSec: 22, text: "" },
    ], meta);
    expect(lyrics.source).toBe("whisper");
    expect(lyrics.lines).toEqual([
      { timeSec: 5, text: "first line" },
      { timeSec: 12.5, text: "שלום עולם" },
    ]);
    expect(lyrics.plain).toBe("first line\nשלום עולם");
    expect(lyrics.instrumental).toBe(false);
  });

  it("drops greedy-decode repeat loops, keeps later chorus repeats", () => {
    const lyrics = transcriptToLyrics([
      { startSec: 10, endSec: 12, text: "la la" },
      { startSec: 12, endSec: 14, text: "la la" },
      { startSec: 14, endSec: 16, text: "la la" },
      { startSec: 90, endSec: 92, text: "la la" },
    ], meta);
    expect(lyrics.lines.map((l) => l.timeSec)).toEqual([10, 90]);
  });

  it("empty transcript is instrumental, not fake lines", () => {
    const lyrics = transcriptToLyrics([], meta);
    expect(lyrics.lines).toEqual([]);
    expect(lyrics.instrumental).toBe(true);
  });
});

describe("16 kHz mono upload encoding", () => {
  it("downmixes + resamples stereo float to mono 16k WAV", async () => {
    const pcm = new Float32Array(44100 * 2); // 1 s stereo
    for (let i = 0; i < 44100; i++) { pcm[i * 2] = 0.5; pcm[i * 2 + 1] = -0.5; }
    const bytes = new Uint8Array(await encodeMono16kWav(pcm, 44100).arrayBuffer());
    const view = new DataView(bytes.buffer);
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16000);
    expect((bytes.length - 44) / 2).toBe(16000);
    // L=+0.5 R=-0.5 downmixes to silence.
    expect(view.getInt16(44, true)).toBe(0);
  });

  it("accepts Int16 stems without a float copy, keeps level", async () => {
    const pcm16 = new Int16Array(44100 * 2).fill(16384);
    const bytes = new Uint8Array(
      await encodeMono16kWav(pcm16, 44100).arrayBuffer());
    const view = new DataView(bytes.buffer);
    expect(Math.abs(view.getInt16(44 + 200, true) - 16384)).toBeLessThan(2);
  });
});

describe("transcribe job client", () => {
  const job = (over: Partial<CompanionJob>): CompanionJob => ({
    id: "j1", model: "whisper-base", heaviness: "eco", type: "transcribe",
    language: "he", status: "running", stage: "transcribing",
    percent: 25, elapsedSec: 10, etaSec: 30, queuePosition: 0,
    warning: null, error: null, ...over,
  });

  it("posts type=transcribe, polls, returns segments", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      const body = url.includes("/result")
        ? { segments: [{ startSec: 1, endSec: 3, text: "hi" }],
            language: "he", durationSec: 240, model: "whisper-base" }
        : url.includes("type=transcribe")
          ? job({ status: "queued", stage: "queued", percent: null })
          : job({ status: "done", stage: "done", percent: 100 });
      return { ok: true, status: 200, json: async () => body };
    }) as typeof fetch;
    const transcript = await transcribeViaCompanionJob(
      "http://127.0.0.1:8787", new Blob(["wav"]), "whisper-base", "he",
      { fetchImpl, sleep: async () => {} });
    expect(calls[0]).toContain("/jobs?type=transcribe&model=whisper-base&language=he");
    expect(transcript.segments[0].text).toBe("hi");
    expect(transcript.language).toBe("he");
  });

  it("abort cancels the companion job", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return { ok: true, status: 200,
        json: async () => job({ status: "queued", stage: "queued" }) };
    }) as typeof fetch;
    const abort = new AbortController();
    abort.abort();
    await expect(transcribeViaCompanionJob(
      "http://127.0.0.1:8787", new Blob(["wav"]), "whisper-tiny", "auto",
      { fetchImpl, sleep: async () => {}, signal: abort.signal }))
      .rejects.toBeInstanceOf(CompanionJobCancelledError);
    expect(calls.some((url) => url.endsWith("/cancel"))).toBe(true);
  });

  it("old companion 501 surfaces the update hint", async () => {
    const fetchImpl = (async () => ({
      ok: false, status: 501,
      json: async () => ({ error: "Update the companion" }),
    })) as unknown as typeof fetch;
    await expect(transcribeViaCompanionJob(
      "http://127.0.0.1:8787", new Blob(["wav"]), "whisper-base", "auto",
      { fetchImpl, sleep: async () => {} }))
      .rejects.toThrow("Update the companion");
  });

  it("status line names the transcribing stage honestly", () => {
    expect(formatCompanionJob(job({}), "Whisper base"))
      .toContain("transcribing on the companion (Whisper)");
  });
});
