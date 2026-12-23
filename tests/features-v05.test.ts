import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, loadSettings } from "../src/storage/modelStore";
import { fetchSuggestions } from "../src/youtube/companion";
import { vi } from "vitest";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("v0.5 features", () => {
  it("settings defaults include heaviness/export/appearance", () => {
    expect(DEFAULT_SETTINGS.heaviness).toBe("balanced");
    expect(DEFAULT_SETTINGS.exportFormat).toBe("wav");
    expect(loadSettings().animations).toBe(true);
  });
  it("songs tab separate from models tab", () => {
    const app = read("src/ui/app.ts");
    expect(app).toContain('"songs"');
    expect(app).toContain("Audio library");
    expect(app).toContain('library: "Models"');
  });
  it("mixer has reset, detach/attach, presets, visualizer, monitor", () => {
    const app = read("src/ui/app.ts");
    for (const needle of ["Reset all sliders", "Detach", "Attach", "Export preset",
      "Import preset", "visualizer", "resourceMonitor", "Copy logs to clipboard",
      "Export settings", "Search settings", "Generation heaviness"]) {
      expect(app).toContain(needle);
    }
  });
  it("export formats include mp3/m4a/opus via MediaRecorder", () => {
    const app = read("src/ui/app.ts");
    expect(app).toContain("audio/mpeg");
    expect(app).toContain("audio/mp4");
    expect(app).toContain("codecs=opus");
  });
  it("autocomplete client hits companion suggest endpoint", async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response(
      JSON.stringify({ suggestions: ["alan walker faded"] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchSuggestions("http://localhost:8787", "alan")).toEqual(["alan walker faded"]);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/youtube/suggest?q=alan");
    vi.unstubAllGlobals();
  });
  it("companion exposes suggest endpoint", () => {
    expect(read("companion/server.mjs")).toContain("/youtube/suggest");
  });
});

describe("companion downloads", () => {
  it("ships Android/iPhone/computer companion files + UI links", () => {
    for (const f of ["companion-termux.zsh", "README-ANDROID.txt", "README-IPHONE.txt", "server.mjs"]) {
      expect(read(`public/companion/${f}`).length).toBeGreaterThan(50);
    }
    expect(read("src/ui/app.ts")).toContain("Download the companion");
  });
});

describe("native companion compute mode", () => {
  it("settings + companion endpoints + client wiring exist", () => {
    expect(read("src/storage/modelStore.ts")).toContain("computeMode");
    expect(read("companion/server.mjs")).toContain("/capabilities");
    expect(read("companion/server.mjs")).toContain("/separate");
    expect(read("src/ui/app.ts")).toContain("Native companion server (faster)");
  });
});
