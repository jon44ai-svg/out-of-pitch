import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mergeCatalog, parseModelCsv, searchModels } from "../src/catalog/csv";
import { hasKnownSize, sizeLabel, totalSizeBytes } from "../src/types";
import { rankFormats } from "../src/youtube/companion";

const bundled = readFileSync(new URL("../public/models.csv", import.meta.url), "utf8");

describe("bundled models.csv", () => {
  const { models, errors } = parseModelCsv(bundled);

  it("parses without errors", () => {
    expect(errors).toEqual([]);
    expect(models.length).toBeGreaterThanOrEqual(12);
  });

  it("has verified sizes for the runnable engines", () => {
    const spleeter = models.find((m) => m.id === "spleeter-2stems-fp16")!;
    expect(totalSizeBytes(spleeter)).toBe(19681017 + 19681024);
    expect(hasKnownSize(spleeter)).toBe(true);
    const mdx = models.find((m) => m.id === "uvr-mdx-net-voc-ft")!;
    expect(totalSizeBytes(mdx)).toBe(66762490);
  });

  it("marks Spleeter 4-stem runnable with 4 stem files (bug #3)", () => {
    const spleeter4 = models.find((m) => m.id === "spleeter-4stems-fp16")!;
    expect(spleeter4.engine).toBe("spleeter");
    expect(spleeter4.stems).toEqual(["vocals", "drums", "bass", "other"]);
    expect(spleeter4.files).toHaveLength(4);
    const runnable = models.filter((m) => m.engine).map((m) => m.id);
    expect(runnable).toEqual(expect.arrayContaining(
      ["spleeter-2stems-fp16", "uvr-mdx-net-voc-ft", "spleeter-4stems-fp16"]));
  });

  it("covers every model Jon listed", () => {
    const names = models.map((m) => m.name.toLowerCase()).join(" ");
    for (const needle of ["bs-roformer", "mel-band", "htdemucs", "mdx", "sam audio", "spleeter", "rvc", "seed-vc", "so-vits", "rubber band", "stable audio", "audioldm"]) {
      expect(names).toContain(needle);
    }
  });
});

describe("CSV import", () => {
  it("handles quoted commas and merges by id", () => {
    const csv = 'id,name,task,runtime,license,engine,sample_rate,stems,homepage,description,files,notes\nx,"Model, X",separation,browser,MIT,,44100,vocals|music,,,"a.onnx|https://example.com/a.onnx|123|",';
    const { models, errors } = parseModelCsv(csv);
    expect(errors).toEqual([]);
    expect(models[0].name).toBe("Model, X");
    expect(models[0].files[0].sizeBytes).toBe(123);
    const merged = mergeCatalog(models, [{ ...models[0], name: "Model Y" }]);
    expect(merged).toHaveLength(1);
    expect(merged[0].name).toBe("Model Y");
  });

  it("reports bad rows instead of crashing", () => {
    const { models, errors } = parseModelCsv("id,name,task\nx,X,bogus-task\n");
    expect(models).toEqual([]);
    expect(errors[0]).toContain("unknown task");
  });

  it("searches and filters", () => {
    const { models } = parseModelCsv(bundled);
    expect(searchModels(models, "roformer", "all").length).toBeGreaterThanOrEqual(2);
    expect(searchModels(models, "", "generation").every((m) => m.task === "generation")).toBe(true);
  });
});

describe("labels and ranking", () => {
  it("formats sizes in MiB", () => {
    expect(sizeLabel(0)).toBe("size unknown");
    expect(sizeLabel(66762490)).toBe("63.7 MiB");
  });

  it("ranks original-language formats before higher-bitrate dubs", () => {
    const ranked = rankFormats([
      { id: "dub", container: "webm", codec: "opus", bitrateKbps: 160, sampleRateHz: 48000, sizeBytes: 1, url: "u", original: false },
      { id: "orig", container: "m4a", codec: "aac", bitrateKbps: 128, sampleRateHz: 44100, sizeBytes: 1, url: "u", original: true },
    ]);
    expect(ranked[0].id).toBe("orig");
  });
});

describe("companion quality tier catalog (roadmap #3a)", () => {
  const { models } = parseModelCsv(bundled);

  it("HTDemucs single is a companion model naming htdemucs.yaml (URL-less file kept)", () => {
    const htdemucs = models.find((m) => m.id === "htdemucs-4s")!;
    expect(htdemucs.runtime).toBe("companion");
    expect(htdemucs.engine).toBe("companion");
    expect(htdemucs.files).toEqual([
      expect.objectContaining({ name: "htdemucs.yaml", url: "" })]);
    expect(htdemucs.license).toContain("scientific use only");
    expect(htdemucs.sizeBytes).toBe(80200000);
  });

  it("generic bs-roformer row no longer claims MIT", () => {
    const bs = models.find((m) => m.id === "bs-roformer")!;
    expect(bs.license).not.toBe("MIT");
    expect(bs.license).toContain("UNLICENSED");
  });

  it("URL-less files survive only for companion runtime rows", () => {
    const csv = [
      "id,name,task,runtime,license,engine,sample_rate,stems,homepage,description,files,notes,size_bytes,size_note",
      "a,A,separation,companion,X,companion,44100,vocals,,d,model.yaml,,,,",
      "b,B,separation,browser,X,,44100,vocals,,d,model.onnx,,,,",
    ].join("\n");
    const parsed = parseModelCsv(csv).models;
    expect(parsed.find((m) => m.id === "a")!.files.map((f) => f.name)).toEqual(["model.yaml"]);
    expect(parsed.find((m) => m.id === "b")!.files).toEqual([]);
  });
});
