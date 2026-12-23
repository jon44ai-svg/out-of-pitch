// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/ui/app";

const catalogCsv = readFileSync("public/models.csv", "utf8");

describe("PWA shell (jsdom)", () => {
  it("renders tabs, studio, and library with search", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(catalogCsv)));
    const root = document.createElement("div");
    document.body.append(root);
    await new App(root).init();

    expect(root.querySelector("h1")?.textContent).toBe("out-of-pitch");
    const tabs = [...root.querySelectorAll(".tab")].map((t) => t.textContent);
    expect(tabs).toEqual(["Studio", "Library", "YouTube", "Settings"]);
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
    expect(root.textContent).toContain("Catalogued — not runnable yet");
    const options = [...root.querySelectorAll(".picker-option")] as HTMLButtonElement[];
    const htdemucs = options.find((o) => o.textContent?.includes("HTDemucs 4-stem"))!;
    expect(htdemucs).toBeDefined();
    expect(htdemucs.disabled).toBe(true);
    expect(htdemucs.textContent).toContain("~135.0 MiB");
    expect(htdemucs.textContent).toContain("engine not wired up yet");
    expect(options.every((o) => !o.textContent?.includes("size unknown"))).toBe(true);
    // Spleeter 4-stem is runnable now (bug #3), not a dead entry.
    const spleeter4 = options.find((o) => o.textContent?.includes("Spleeter 4-stem"))!;
    expect(spleeter4.disabled).toBe(false);
    spleeter4.click();
    expect(root.textContent).toContain("No saved songs yet");
    expect((root.querySelector('button[aria-label="Separation model"]') as HTMLButtonElement).textContent)
      .toContain("Spleeter 4-stem");

    const libraryTab = [...root.querySelectorAll(".tab")].find((t) => t.textContent === "Library") as HTMLButtonElement;
    libraryTab.click();
    expect(root.textContent).toContain("Spleeter 2-stem");
    expect(root.textContent).toContain("37.5 MiB");
    expect(root.textContent).toContain("Import model CSV");

    const search = root.querySelector('input[type="search"]') as HTMLInputElement;
    search.value = "roformer";
    search.dispatchEvent(new Event("input"));
    expect(root.textContent).toContain("RoFormer");
    expect(root.textContent).not.toContain("Spleeter 2-stem (fp16)");

    const settingsTab = [...root.querySelectorAll(".tab")].find((t) => t.textContent === "Settings") as HTMLButtonElement;
    settingsTab.click();
    expect(root.textContent).toContain("Model downloads");
    expect(root.textContent).toMatch(/WebGPU|WASM/);
    vi.unstubAllGlobals();
  });
});
