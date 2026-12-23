import { describe, expect, it, vi } from "vitest";
import {
  companionDiscoveryUrls, decideDiscovery, discoverCompanion, probeCompanion,
  type CompanionProbe,
} from "../src/youtube/companion";
import { cleanModelNote, cleanSizeNote, modelSizeLabel, type AudioModel } from "../src/types";

/**
 * Roadmap #6 (2026-12-24): companion auto-discovery across loopback
 * ports, plus Jon's UI-text cleanup ("Is this text even relevant?" —
 * model size provenance parentheticals).
 */
describe("companion discovery", () => {
  it("candidate URLs: configured first, then 127.0.0.1/localhost 8787-8790, deduped", () => {
    expect(companionDiscoveryUrls("http://localhost:8787")).toEqual([
      "http://localhost:8787",
      "http://127.0.0.1:8787",
      "http://127.0.0.1:8788", "http://localhost:8788",
      "http://127.0.0.1:8789", "http://localhost:8789",
      "http://127.0.0.1:8790", "http://localhost:8790",
    ]);
    expect(companionDiscoveryUrls("http://192.168.1.5:9000/")[0]).toBe("http://192.168.1.5:9000");
  });

  it("found on another port updates the URL and switches mode (no explicit choice)", async () => {
    const probe = vi.fn(async (url: string): Promise<CompanionProbe> =>
      url === "http://127.0.0.1:8789"
        ? { reachable: true, version: "0.7.19" }
        : { reachable: false });
    const discovery = await discoverCompanion("http://localhost:8787", probe);
    expect(discovery.found).toEqual({ url: "http://127.0.0.1:8789", version: "0.7.19" });
    expect(probe).toHaveBeenCalledTimes(discovery.probed.length);
    expect(decideDiscovery("http://localhost:8787", "local", undefined, discovery))
      .toEqual(expect.objectContaining({
        companionUrl: "http://127.0.0.1:8789", urlChanged: true,
        mode: "companion", switched: true,
      }));
  });

  it("configured URL wins when it answers (custom URL never replaced)", async () => {
    const probe = async (): Promise<CompanionProbe> => ({ reachable: true, version: "0.7.19" });
    const discovery = await discoverCompanion("http://192.168.1.5:9000", probe);
    expect(discovery.found?.url).toBe("http://192.168.1.5:9000");
    expect(decideDiscovery("http://192.168.1.5:9000", "companion", true, discovery).urlChanged)
      .toBe(false);
  });

  it("explicit local is not overridden, but the found URL still updates", async () => {
    const discovery = { found: { url: "http://127.0.0.1:8788", version: "0.7.19" }, probed: [] };
    expect(decideDiscovery("http://localhost:8787", "local", true, discovery))
      .toEqual(expect.objectContaining({
        companionUrl: "http://127.0.0.1:8788", urlChanged: true,
        mode: "local", switched: false,
      }));
  });

  it("none found keeps config and mode untouched", async () => {
    const probe = async (): Promise<CompanionProbe> => ({ reachable: false });
    const discovery = await discoverCompanion("http://localhost:8787", probe);
    expect(discovery.found).toBeUndefined();
    expect(decideDiscovery("http://localhost:8787", "local", undefined, discovery))
      .toEqual(expect.objectContaining({
        companionUrl: "http://localhost:8787", urlChanged: false, mode: "local",
      }));
  });

  it("wrong service on a port is rejected; old companion (version, no service) accepted", async () => {
    const other = vi.fn(async () => new Response(
      JSON.stringify({ ok: true, service: "some-other-server", version: "1.0" })));
    await expect(probeCompanion("http://127.0.0.1:8788", 100, other as typeof fetch))
      .resolves.toEqual({ reachable: false });
    const anonymous = vi.fn(async () => new Response(JSON.stringify({ ok: true })));
    await expect(probeCompanion("http://127.0.0.1:8788", 100, anonymous as typeof fetch))
      .resolves.toEqual({ reachable: false });
    const old = vi.fn(async () => new Response(
      JSON.stringify({ ok: true, version: "0.7.5" })));
    await expect(probeCompanion("http://127.0.0.1:8788", 100, old as typeof fetch))
      .resolves.toEqual({ reachable: true, version: "0.7.5" });
  });
});

describe("clean model size / note display", () => {
  const base: AudioModel = {
    id: "x", name: "X", task: "separation", description: "", runtime: "browser",
    license: "MIT", homepage: "", files: [],
  };

  it("approximate catalog size is one clean number, provenance note dropped", () => {
    const spleeter4 = {
      ...base, sizeBytes: 78800000,
      sizeNote: "~19.7 MB x 4 files (HF listing; exact bytes unverified)",
    };
    expect(modelSizeLabel(spleeter4)).toBe("~75.1 MiB");
  });

  it("exact file sizes stay exact; partial known sizes are approximate", () => {
    const exact = { ...base, files: [{ name: "a.onnx", url: "u", sizeBytes: 1048576 }] };
    expect(modelSizeLabel(exact)).toBe("1.0 MiB");
    const partial = {
      ...base,
      files: [
        { name: "a.onnx", url: "u", sizeBytes: 1048576 },
        { name: "b.onnx", url: "u", sizeBytes: 0 },
      ],
    };
    expect(modelSizeLabel(partial)).toBe("~1.0 MiB");
  });

  it("size-note fallback strips parentheticals/trailing clauses; pure provenance is unknown", () => {
    expect(cleanSizeNote("size depends on trained voice model; no official pretrained voice"))
      .toBe("size depends on trained voice model");
    expect(cleanSizeNote("size unverified — see docs/research/more-models.md")).toBe("");
    expect(modelSizeLabel({ ...base, sizeNote: "size unverified — see docs/research/x.md" }))
      .toBe("size unknown");
  });

  it("catalog notes lose provenance sentences, keep the rest", () => {
    expect(cleanModelNote("Download-on-demand; credit UVR. Exact bytes/sha256 unverified (~66.8 MB)."))
      .toBe("Download-on-demand; credit UVR.");
    expect(cleanModelNote("Exact ONNX bytes/sha256 in unblend registry; unverified here.")).toBe("");
    expect(cleanModelNote(undefined)).toBe("");
  });
});
