/** Code written for the types of 3.0.0 still compiles against the corrected ones, with `strict` on. */
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));

function diagnose(code: string): string[] {
  const path = `${root}src/__tests__/__fixtures__/client-usage.ts`;
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    esModuleInterop: true,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    types: ["node"],
    typeRoots: [`${root}node_modules/@types`],
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (name) => name === path || fileExists.call(host, name);
  host.readFile = (name) => (name === path ? code : readFile.call(host, name));
  host.getSourceFile = (name, languageVersion, onError, shouldCreate) =>
    name === path ? ts.createSourceFile(name, code, languageVersion, true) : getSourceFile.call(host, name, languageVersion, onError, shouldCreate);
  const program = ts.createProgram([path], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
}

const SETUP = `
import { CodmirClient } from "../../client";
import type { CreateTestCaseInput, TestCaseStatus, TicketType } from "../../types";
const client = new CodmirClient({ apiKey: "k" });
`;

describe("the types of the API client", () => {
  it("old code still compiles", () => {
    const diagnostics = diagnose(`${SETUP}
export async function old(): Promise<string> {
  await client.createTicket({ title: "Fix login bug", type: "bug", priority: "high", projectId: "cjld2cjxh0000qzrmn831i7rn" });
  const input: CreateTestCaseInput = { title: "Login works", projectId: "p", steps: [{ order: 1, action: "A", expectedResult: "a" }] };
  await client.createTestCase(input);
  await client.createProject({ name: "Web", slug: "web", organizationId: "org_1" });
  const status: TestCaseStatus = "draft";
  await client.updateTestCase("p", "TC-7", { status });
  return client.chat("How is auth implemented?", { projectId: "p" });
}
`);
    expect(diagnostics, diagnostics.join("\n")).toEqual([]);
  }, 60_000);

  it("a ticket can be a story or research", () => {
    const diagnostics = diagnose(`${SETUP}
export const types: TicketType[] = ["story", "research"];
export const made = client.createTicket({ title: "t", type: "story", projectId: "p" });
`);
    expect(diagnostics, diagnostics.join("\n")).toEqual([]);
  }, 60_000);

  it("control: a ticket can not be a chore", () => {
    const diagnostics = diagnose(`${SETUP}
export const made = client.createTicket({ title: "t", type: "chore", projectId: "p" });
`);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain(`Type '"chore"' is not assignable to type 'TicketType | undefined'`);
  }, 60_000);
});
