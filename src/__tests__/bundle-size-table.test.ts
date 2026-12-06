import { describe, expect, it } from "vitest";
// @ts-expect-error a plain .mjs script with no declaration file
import { compareRows, END, parseTable, replaceBlock, START, entriesOf } from "../../scripts/bundle-size.mjs";

interface Row {
  entry: string;
  min: number;
  gz: number;
  lazyMin?: number;
  lazyGz?: number;
}

const README = [
  "## Bundle size",
  START,
  "Measured with esbuild.",
  "",
  "| Entry | Minified | Minified + gzip |",
  "| --- | --- | --- |",
  "| `@codmir/sdk` | 139.7 kB, 59.5 kB of it zod | 41.1 kB |",
  "| `@codmir/sdk/replay` | 109.9 kB, plus 75.7 kB for rrweb | 36.4 kB, plus 23.4 kB for rrweb |",
  "| `@codmir/sdk/feedback` | 8.9 kB | 3.8 kB, with the URL helpers it shares with tracing |",
  "| `codmir-logs` (the command, a Node program) | 117.8 kB | 43.3 kB |",
  "",
  "Some prose with a number, 5.4 kB.",
  END,
  "## Requirements",
].join("\n");

const measured: Row[] = [
  { entry: "@codmir/sdk", min: 139.7, gz: 41.1 },
  { entry: "@codmir/sdk/replay", min: 109.9, gz: 36.4, lazyMin: 75.7, lazyGz: 23.4 },
  { entry: "@codmir/sdk/feedback", min: 8.9, gz: 3.8 },
  { entry: "codmir-logs", min: 117.8, gz: 43.3 },
];

const withRow = (entry: string, change: Partial<Row>): Row[] => measured.map((m) => (m.entry === entry ? { ...m, ...change } : m));

describe("parseTable", () => {
  it("reads the rows between the markers: the first number of each column, and the lazy chunk", () => {
    expect(parseTable(README)).toEqual(measured);
  });

  it("reads only the block between the markers", () => {
    const other = `| \`@codmir/sdk/elsewhere\` | 1.0 kB | 1.0 kB |\n${README}\n| \`@codmir/sdk/after\` | 1.0 kB | 1.0 kB |`;
    expect(parseTable(other).map((r: Row) => r.entry)).toEqual(measured.map((m) => m.entry));
  });

  it("throws when the markers are missing", () => {
    expect(() => parseTable("| `@codmir/sdk` | 1.0 kB | 1.0 kB |")).toThrow(/bundle-size:start/);
  });
});

describe("compareRows", () => {
  it("passes a table that matches", () => {
    expect(compareRows(parseTable(README), measured)).toEqual([]);
  });

  it("passes a row 0.1 kB off in either column", () => {
    expect(compareRows(withRow("@codmir/sdk/feedback", { min: 9.0, gz: 3.7 }), measured)).toEqual([]);
  });

  it("passes a row exactly 0.2 kB off", () => {
    expect(compareRows(withRow("@codmir/sdk/feedback", { min: 9.1 }), measured)).toEqual([]);
  });

  it("fails a row 0.3 kB off, and names the row and the column", () => {
    const problems = compareRows(withRow("@codmir/sdk/feedback", { min: 9.2 }), measured);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("@codmir/sdk/feedback");
    expect(problems[0]).toContain("minified");
    const gz = compareRows(withRow("@codmir/sdk/feedback", { gz: 3.5 }), measured);
    expect(gz).toHaveLength(1);
    expect(gz[0]).toContain("gzip");
  });

  it("lets a gzip size differ by 1% of a large entry, since gzip output differs between zlib builds", () => {
    expect(compareRows(withRow("codmir-logs", { gz: 43.6 }), measured)).toEqual([]);
    const off = compareRows(withRow("codmir-logs", { gz: 43.8 }), measured);
    expect(off).toHaveLength(1);
    expect(off[0]).toContain("gzip");
  });

  it("keeps a minified size to 0.2 kB, however large the entry", () => {
    const problems = compareRows(withRow("codmir-logs", { min: 118.1 }), measured);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("minified");
  });

  it("names every row that is off", () => {
    const documented = withRow("@codmir/sdk", { gz: 50 }).map((r) => (r.entry === "codmir-logs" ? { ...r, min: 1 } : r));
    const problems = compareRows(documented, measured);
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain("@codmir/sdk:");
    expect(problems.join("\n")).toContain("codmir-logs:");
  });

  it("fails a lazy chunk that is off", () => {
    const problems = compareRows(withRow("@codmir/sdk/replay", { lazyMin: 76.0 }), measured);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("lazy chunk");
  });

  it("fails an entry with no row", () => {
    const problems = compareRows(measured.filter((m) => m.entry !== "@codmir/sdk/replay"), measured);
    expect(problems).toEqual(["@codmir/sdk/replay: the README has no row for this entry"]);
  });

  it("fails a row for an entry that does not exist", () => {
    const problems = compareRows([...measured, { entry: "@codmir/sdk/gone", min: 1, gz: 1 }], measured);
    expect(problems).toEqual(["@codmir/sdk/gone: the README has a row for an entry that does not exist"]);
  });
});

describe("replaceBlock", () => {
  it("replaces what is between the markers and nothing else", () => {
    const out = replaceBlock(README, `${START}\nnew\n${END}`);
    expect(out).toBe(["## Bundle size", START, "new", END, "## Requirements"].join("\n"));
  });
});

describe("entriesOf", () => {
  it("lists every export but ./package.json, the root first", () => {
    const pkg = {
      exports: {
        "./package.json": "./package.json",
        ".": { import: { default: "./dist/index.js" } },
        "./logs/node": { import: { default: "./dist/logs/node.js" } },
      },
    };
    expect(entriesOf(pkg)).toEqual([
      { entry: "@codmir/sdk", file: "./dist/index.js", key: "." },
      { entry: "@codmir/sdk/logs/node", file: "./dist/logs/node.js", key: "./logs/node" },
    ]);
  });
});
