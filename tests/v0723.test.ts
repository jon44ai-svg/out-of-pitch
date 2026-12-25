import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseModelCsv } from "../src/catalog/csv";
import { mdxParamsFor } from "../src/engines/mdx";
import { isRunnable } from "../src/engines/registry";
import { modelPurposeGroup, stemLabel } from "../src/types";
import { companionModelParam, MDX_NATIVE_IDS } from "../src/youtube/companion";

// @ts-expect-error companion server is plain .mjs without types
import { isMdxNativeModelId, MDX_NATIVE_MODELS } from "../companion/server.mjs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * Roadmap #8 (v0.7.23): MDX variants + KARA_2. All three verified
 * 2026-12-24 by download (exact bytes + sha256) and real-graph smoke
 * on the VM; params cross-checked vs UVR/audio-separator model data.
 */
const EXPECTED = {
  "uvr-mdx-net-inst-hq-3": {
    size: 66759214, sha: "317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc",
    stems: ["accompaniment", "vocals"],
    params: { nFft: 6144, dimF: 3072, dimT: 256, compensate: 1.022,
      primaryStem: "accompaniment", residualStem: "vocals" },
    group: "Instrumental — karaoke backing",
  },
  "kim-vocal-2": {
    size: 66759214, sha: "ce74ef3b6a6024ce44211a07be9cf8bc6d87728cc852a68ab34eb8e58cde9c8b",
    stems: ["vocals", "accompaniment"],
    params: { nFft: 7680, dimF: 3072, dimT: 256, compensate: 1.009,
      primaryStem: "vocals", residualStem: "accompaniment" },
    group: "Vocals / instrumental",
  },
  "uvr-mdxnet-kara-2": {
    size: 52786726, sha: "bf32e15105a09c0f7dddd2b67346146334d6f3ecb399ed7638eba2ab07cbf5f4",
    stems: ["lead-vocals", "backing-vocals"],
    params: { nFft: 5120, dimF: 2048, dimT: 256, compensate: 1.065,
      primaryStem: "backing-vocals", residualStem: "lead-vocals" },
    group: "Karaoke — lead / backing vocals",
  },
} as const;

describe("roadmap #8 MDX variants catalog + params", () => {
  const { models, errors } = parseModelCsv(read("public/models.csv"));

  it.each(Object.entries(EXPECTED))("%s runnable, pinned, honest stems", (id, exp) => {
    expect(errors).toEqual([]);
    const model = models.find((m) => m.id === id)!;
    expect(model).toBeTruthy();
    expect(model.engine).toBe("mdx");
    expect(isRunnable(model.engine)).toBe(true);
    expect(model.stems).toEqual(exp.stems);
    expect(model.files).toHaveLength(1);
    expect(model.files[0].sizeBytes).toBe(exp.size);
    expect(model.files[0].sha256).toBe(exp.sha);
    expect(mdxParamsFor(id)).toEqual(exp.params);
    expect(modelPurposeGroup(model)).toBe(exp.group);
    // No provenance jargon in the user-facing description.
    expect(model.description).not.toMatch(/n_fft|sha256|unverified|HF listing/i);
  });

  it("KARA_2 description is honest about full-mix backing stem", () => {
    const kara = models.find((m) => m.id === "uvr-mdxnet-kara-2")!;
    expect(kara.description).toContain("lead vs backing");
    expect(kara.description).toContain("instruments");
    expect(kara.license).toContain("No stated license");
  });

  it("stem labels are plain words", () => {
    expect(stemLabel("lead-vocals")).toBe("Lead vocals");
    expect(stemLabel("backing-vocals")).toBe("Backing vocals");
    expect(stemLabel("vocals")).toBe("Vocals");
  });

  it("picker groups: fast / 4-stem fallbacks by shape", () => {
    expect(modelPurposeGroup({ id: "voc-ft-4x", stems: ["vocals", "accompaniment"] }))
      .toBe("Fast vocals (lower quality)");
    expect(modelPurposeGroup({ id: "scnet-int8", stems: ["drums", "bass", "other", "vocals"] }))
      .toContain("4-stem");
  });
});

describe("roadmap #8 companion native route", () => {
  it("allowlist specs mirror browser params + catalog pins", () => {
    for (const [id, exp] of Object.entries(EXPECTED)) {
      expect(isMdxNativeModelId(id)).toBe(true);
      expect(MDX_NATIVE_IDS.has(id)).toBe(true);
      const spec = MDX_NATIVE_MODELS[id];
      expect(spec.nFft).toBe(exp.params.nFft);
      expect(spec.dimF).toBe(exp.params.dimF);
      expect(spec.dimT).toBe(exp.params.dimT);
      expect(spec.compensate).toBe(exp.params.compensate);
      expect(spec.primaryStem).toBe(exp.params.primaryStem);
      expect(spec.residualStem).toBe(exp.params.residualStem);
      expect(spec.file.sizeBytes).toBe(exp.size);
      expect(spec.file.sha256).toBe(exp.sha);
      expect([...spec.stems].sort()).toEqual([...exp.stems].sort());
      // PWA sends the catalog id so the companion runs it natively.
      expect(companionModelParam({ id, engine: "mdx", files: [{ name: spec.file.name }] }))
        .toBe(id);
    }
  });

  it("public companion copies stay identical", () => {
    expect(read("public/companion/mdx_separate.py")).toBe(read("companion/mdx_separate.py"));
    expect(read("public/companion/server.mjs")).toBe(read("companion/server.mjs"));
  });

  it("mdx_separate.py selftest covers KARA_2 lead/backing shapes", () => {
    try {
      execFileSync("python3", ["-c", "import numpy"], { stdio: "ignore" });
    } catch {
      return; // CI runner has no numpy; selftest runs on VM/phone
    }
    const out = execFileSync("python3",
      [new URL("../companion/mdx_separate.py", import.meta.url).pathname, "--selftest"],
      { encoding: "utf8", timeout: 120_000 });
    expect(out).toContain("selftest ok");
  });
});
