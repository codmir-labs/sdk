/**
 * Nine options were typed and documented as "accepted, not read" while nothing read them, so an app that set one
 * believed it did something. They are gone from the public types. Each case compiles a call that passes the option
 * against the built type files (`dist/**\/*.d.ts`) and expects an excess-property error naming it, and compiles the same
 * call without it and expects none, so the case cannot pass by failing for another reason. Skips without a build; CI
 * runs this file after one.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));
const hasDist = existsSync(`${root}dist/index.d.ts`) && existsSync(`${root}dist/react-native/index.d.ts`);

interface Removed {
  option: string;
  /** The entry whose type held it. */
  entry: string;
  /** The call that passed it, with `OPTION` where the option goes (`""` for the control). */
  call: (extra: string) => string;
}

const KEY = `clientKey: "osk_example"`;

const REMOVED: Removed[] = [
  { option: "enableReplay", entry: "nextjs", call: (x) => `import { init } from "@codmir/sdk/nextjs";\ninit({ ${KEY}${x} });` },
  { option: "captureResponseBody", entry: "express", call: (x) => `import { init } from "@codmir/sdk/express";\ninit({ ${KEY}${x} });` },
  { option: "captureNativeCrashes", entry: "react-native", call: (x) => `import { init } from "@codmir/sdk/react-native";\ninit({ ${KEY}${x} });` },
  { option: "trackScreenViews", entry: "react-native", call: (x) => `import { init } from "@codmir/sdk/react-native";\ninit({ ${KEY}${x} });` },
  { option: "trackAppState", entry: "react-native", call: (x) => `import { init } from "@codmir/sdk/react-native";\ninit({ ${KEY}${x} });` },
  { option: "includeDeviceInfo", entry: "react-native", call: (x) => `import { init } from "@codmir/sdk/react-native";\ninit({ ${KEY}${x} });` },
  { option: "secretKey", entry: "overseer", call: (x) => `import { init } from "@codmir/sdk/overseer";\ninit({ ${KEY}${x} });` },
  {
    option: "autoApplyDataFix",
    entry: "overseer",
    call: (x) => `import type { SelfHealingConfig } from "@codmir/sdk/overseer";\nexport const config: SelfHealingConfig = { enabled: true${x} };`,
  },
  {
    option: "autoApplyEdgeFix",
    entry: "overseer",
    call: (x) => `import type { SelfHealingConfig } from "@codmir/sdk/overseer";\nexport const config: SelfHealingConfig = { enabled: true${x} };`,
  },
];

let dir = "";
const diagnostics = new Map<string, string[]>();

beforeAll(() => {
  if (!hasDist) return;
  dir = mkdtempSync(join(tmpdir(), "codmir-removed-options-"));
  const files: string[] = [];
  for (const r of REMOVED) {
    for (const [kind, extra] of [["refused", `, ${r.option}: true`], ["control", ""]] as const) {
      const file = join(dir, `${r.option}-${kind}.ts`);
      writeFileSync(file, r.call(extra));
      files.push(file);
    }
  }
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    types: ["node"],
    typeRoots: [`${root}node_modules/@types`],
    baseUrl: root,
    paths: { "@codmir/sdk/*": ["dist/*/index.d.ts", "dist/*.d.ts"] },
  });
  for (const file of files) {
    const source = program.getSourceFile(file)!;
    const found = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)];
    diagnostics.set(file, found.map((d) => `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`));
  }
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!hasDist)("options that nothing read are not in the public types", () => {
  it.each(REMOVED.map((r) => [`${r.option} (${r.entry}) is refused as an unknown property, and the call without it compiles`, r] as const))(
    "%s",
    (_name, r) => {
      const refused = diagnostics.get(join(dir, `${r.option}-refused.ts`));
      expect(refused?.some((d) => d.startsWith("TS2353") && d.includes(`'${r.option}'`)), `an excess-property error naming ${r.option}: ${JSON.stringify(refused)}`).toBe(true);
      expect(diagnostics.get(join(dir, `${r.option}-control.ts`)), `the call without ${r.option} compiles`).toEqual([]);
    },
  );
});
