import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
  publishConfig?: { access?: string; provenance?: boolean };
};
const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8").split("\n");

// The lines of the block under `key:` at the given indent, from the line after it to the next key at that indent or less.
function block(lines: string[], key: string, indent: number): string[] {
  const start = lines.findIndex((line) => line === `${" ".repeat(indent)}${key}:`);
  if (start < 0) throw new Error(`ci.yml has no ${key} at indent ${indent}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.trim() !== "" && line.length - line.trimStart().length <= indent);
  return end < 0 ? rest : rest.slice(0, end);
}

describe("npm publish config", () => {
  it("publishes a public package with a provenance attestation", () => {
    expect(pkg.publishConfig?.provenance).toBe(true);
    expect(pkg.publishConfig?.access).toBe("public");
  });

  it("lets the release job mint the OIDC token the attestation needs", () => {
    const permissions = block(block(block(ci, "jobs", 0), "release", 2), "permissions", 4);
    expect(permissions.map((line) => line.trim())).toContain("id-token: write");
  });
});
