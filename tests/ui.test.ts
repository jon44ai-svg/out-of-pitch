// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/ui/app";
import { version as pkgVersion } from "../package.json";

const catalogCsv = readFileSync("public/models.csv", "utf8");

describe("PWA shell (jsdom)", () => {
  it("renders tabs, studio, and library with search", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(catalogCsv)));
    const root = document.createElement("div");
    document.body.append(root);
    await new App(root).init();

    expect(root.querySelector("h1")?.textContent).toBe("out-of-pitch");
    const tabs = [...root.querySelectorAll(".tab")].map((t) => t.textContent);
    expect(tabs).toEqual(["Studio", "Songs", "Models", "YouTube", "Settings"]);
    expect(root.textContent).toContain("Separate into stems");
    // Bug #1: separate saved-song selector + model sizes in the model selector.
    expect(root.textContent).toContain("No saved songs yet");
    // Bug #3: no Android-default widgets — custom in-app picker, grouped
    // runnable vs catalogued-only, dead models disabled with the reason.
    expect(root.querySelector("select")).toBeNull();
    for (const input of root.querySelectorAll('input[type="file"]')) {
      expect(input.classList.contains("hidden-file")).toBe(true);
    }
    const modelButton = root.querySelector('button[aria-label="Separation model"]') as HTMLButtonElement;
    expect(modelButton).not.toBeNull();
    modelButton.click();
    expect(root.textContent).toContain("Works in this browser");
    expect(root.textContent).toContain("Companion quality — needs the companion");
    expect(root.textContent).toContain("Catalogued — not runnable yet");
    const options = [...root.querySelectorAll(".picker-option")] as HTMLButtonElement[];
    // Roadmap #3a: HTDemucs is selectable companion quality, with the
    // first-run companion download + scientific-only license in the hint.
    const htdemucs = options.find((o) => o.textContent?.includes("HTDemucs 4-stem"))!;
    expect(htdemucs).toBeDefined();
    expect(htdemucs.disabled).toBe(false);
    expect(htdemucs.textContent).toContain("runs on your companion");
    expect(htdemucs.textContent).toContain("first run downloads");
    expect(htdemucs.textContent).toContain("scientific use only");
    const catalogued = options.find((o) => o.textContent?.includes("HTDemucs 6-stem"))!;
    expect(catalogued.disabled).toBe(true);
    expect(catalogued.textContent).toContain("engine not wired up yet");
    // Clean sizes everywhere (Jon: provenance text is not relevant);
    // only BS-RoFormer anvuew honestly has no verified size.
    expect(options.filter((o) => o.textContent?.includes("size unknown"))
      .every((o) => o.textContent?.includes("anvuew"))).toBe(true);
    expect(options.every((o) => !/unverified|HF listing|exact bytes/i.test(o.textContent ?? "")))
      .toBe(true);
    // Spleeter 4-stem is runnable now (bug #3), not a dead entry.
    const spleeter4 = options.find((o) => o.textContent?.includes("Spleeter 4-stem"))!;
    expect(spleeter4.disabled).toBe(false);
    spleeter4.click();
    expect(root.textContent).toContain("No saved songs yet");
    expect((root.querySelector('button[aria-label="Separation model"]') as HTMLButtonElement).textContent)
      .toContain("Spleeter 4-stem");

    const libraryTab = [...root.querySelectorAll(".tab")].find((t) => t.textContent === "Models") as HTMLButtonElement;
    libraryTab.click();
    expect(root.textContent).toContain("Spleeter 2-stem");
    expect(root.textContent).toContain("37.5 MiB");
    expect(root.textContent).toContain("Import model CSV");

    const search = root.querySelector('input[type="search"]') as HTMLInputElement;
    search.value = "roformer";
    search.dispatchEvent(new Event("input"));
    await new Promise((r) => setTimeout(r, 150)); // search debounce (v0.7.28)
    expect(root.textContent).toContain("RoFormer");
    expect(root.textContent).not.toContain("Spleeter 2-stem (fp16)");

    const settingsTab = [...root.querySelectorAll(".tab")].find((t) => t.textContent === "Settings") as HTMLButtonElement;
    settingsTab.click();
    expect(root.textContent).toContain("Model downloads");
    expect(root.textContent).toMatch(/WebGPU|WASM/);
    vi.unstubAllGlobals();
  });

  it("shows version, Cancel is inert while idle, dead stored model falls back (bug #5)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(catalogCsv)));
    // Older build stored HTDemucs (engine pending) as active separation model.
    localStorage.setItem("out-of-pitch:active-models", JSON.stringify({ separation: "htdemucs-ft" }));
    const root = document.createElement("div");
    document.body.append(root);
    await new App(root).init();

    // Version visible, so a stale cached build is obvious.
    expect(root.querySelector(".tagline")?.textContent).toContain(`v${pkgVersion}`);
    // Studio is not stuck on the dead model: falls back to a runnable one.
    const modelButton = root.querySelector('button[aria-label="Separation model"]') as HTMLButtonElement;
    expect(modelButton.textContent).toContain("Spleeter 2-stem");
    expect(modelButton.textContent).not.toContain("HTDemucs");
    // Cancel only live while something runs; Separate needs a song first.
    const buttons = [...root.querySelectorAll("button")] as HTMLButtonElement[];
    expect(buttons.find((b) => b.textContent === "Cancel")!.disabled).toBe(true);
    expect(buttons.find((b) => b.textContent === "Separate into stems")!.disabled).toBe(true);
    localStorage.removeItem("out-of-pitch:active-models");
    vi.unstubAllGlobals();
  });

  it("YouTube tab has search (bug #4) and a result lists formats", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/youtube/search")) {
        expect(u).toContain("q=get%20lucky");
        return new Response(JSON.stringify({
          query: "get lucky",
          results: [{
            id: "abc", title: "Get Lucky (Official)", url: "https://www.youtube.com/watch?v=abc",
            durationSec: 248, channel: "Daft Punk", viewCount: 1_200_000,
            thumbnailUrl: "https://i.ytimg.com/mid.jpg",
          }],
        }));
      }
      if (u.includes("/youtube/formats")) {
        return new Response(JSON.stringify({
          title: "Get Lucky (Official)", durationSec: 248,
          formats: [{
            id: "251", container: "webm", codec: "opus", bitrateKbps: 160,
            sampleRateHz: 48000, sizeBytes: 5_000_000, url: "https://rr.googlevideo.com/x",
          }],
        }));
      }
      return new Response(catalogCsv);
    });
    vi.stubGlobal("fetch", fetchMock);
    const root = document.createElement("div");
    document.body.append(root);
    await new App(root).init();

    const ytTab = [...root.querySelectorAll(".tab")].find((t) => t.textContent === "YouTube") as HTMLButtonElement;
    ytTab.click();
    // Search box first, paste-URL kept below it.
    const search = root.querySelector('input[aria-label="Search YouTube"]') as HTMLInputElement;
    expect(search).not.toBeNull();
    expect(root.querySelector('input[aria-label="YouTube URL"]')).not.toBeNull();
    expect(root.textContent).toContain("Search YouTube");
    expect(root.textContent).toContain("Or paste a YouTube URL");

    search.value = "get lucky";
    const searchButton = [...root.querySelectorAll("button")].find((b) => b.textContent === "Search") as HTMLButtonElement;
    searchButton.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Get Lucky (Official)"));
    expect(root.textContent).toContain("Daft Punk · 4:08 · 1.2M views");
    expect(root.querySelector("img.yt-thumb")).not.toBeNull();

    // Picking the result lists its audio formats (existing chooser).
    const pick = [...root.querySelectorAll(".yt-result button")]
      .find((b) => b.textContent === "List audio formats") as HTMLButtonElement;
    pick.click();
    await vi.waitFor(() => expect(root.textContent).toContain("160 kbps"));
    expect(root.textContent).toContain("Use this");
    vi.unstubAllGlobals();
  });
});
