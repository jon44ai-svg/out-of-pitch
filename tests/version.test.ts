import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { APP_VERSION } from "../src/version";

/** Regression: header showed v0.4.2 on the v0.6.1 deploy because
 *  src/version.ts was a hand-edited literal nobody bumped. APP_VERSION is
 *  now derived from package.json; this guards that wiring. */
describe("APP_VERSION single source of truth", () => {
  it("matches package.json version", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    expect(APP_VERSION).toBe(pkg.version);
  });

  it("is a semver string", () => {
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
