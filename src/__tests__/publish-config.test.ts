import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  publishConfig?: { access?: string; provenance?: boolean };
};

// The release workflow's side of it, `id-token: write`, is checked in .github/release/release-job.test.mjs.
describe("npm publish config", () => {
  it("publishes a public package with a provenance attestation", () => {
    expect(pkg.publishConfig?.provenance).toBe(true);
    expect(pkg.publishConfig?.access).toBe("public");
  });
});
