import {mkdtemp, mkdir, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect, it, onTestFinished} from "vitest";
import {scanRepository} from "./repository.js";
import {automaticScannerSelection, entireScanRoot} from "./selection.js";

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "smokinggun-source-bounds-"));
  onTestFinished(() => rm(root, {recursive: true, force: true}));
  return root;
}

function scan(root: string, limits: {maxDepth?: number; maxFiles?: number; maxDirectories?: number}) {
  return scanRepository(root, {
    configDigest: "d".repeat(64),
    selection: automaticScannerSelection(),
    scope: entireScanRoot(),
    sourceCaptureLimits: {
      maxFiles: 10,
      maxDirectories: 10,
      maxDepth: 10,
      maxFileBytes: 1024,
      maxTotalBytes: 4096,
      ...limits,
    },
  });
}

it("makes bounded traversal visible in every applicable coverage claim", async () => {
  const root = await temporaryRoot();
  await writeFile(join(root, "a.ts"), "export const a = 1;\n", "utf8");
  await writeFile(join(root, "b.ts"), "export const b = 2;\n", "utf8");

  const result = await scan(root, {maxFiles: 1});

  expect(result.report.diagnostics).toContainEqual(expect.objectContaining({code: "source-traversal-bounded"}));
  expect(result.report.coverage.length).toBeGreaterThan(0);
  expect(result.report.coverage.every((coverage) => coverage.parseStatus !== "complete")).toBe(true);
});

it("makes depth-bounded traversal visible instead of reporting an unmatched clean scope", async () => {
  const root = await temporaryRoot();
  await mkdir(join(root, "nested"));
  await writeFile(join(root, "nested", "a.ts"), "export const a = 1;\n", "utf8");

  const result = await scan(root, {maxDepth: 0});

  expect(result.report.diagnostics).toContainEqual(
    expect.objectContaining({code: "source-traversal-bounded", detail: expect.stringContaining("depth")}),
  );
  expect(result.report.diagnostics).not.toContainEqual(expect.objectContaining({code: "scan-scope-unmatched"}));
});

it.each([{maxFiles: 1}, {maxDirectories: 2}])("reserves %j for runtime source", async (limits) => {
  const root = await temporaryRoot();
  await mkdir(join(root, "docs"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "docs", "guide.ts"), "export const guide = 1;\n", "utf8");
  await writeFile(join(root, "src", "runtime.ts"), "for (const value of values) values.includes(value);\n", "utf8");

  const result = await scan(root, limits);

  expect(result.report.findings.length).toBeGreaterThan(0);
  expect(result.report.findings.every((finding) => finding.location.path === "src/runtime.ts")).toBe(true);
  expect(result.report.coverage[0]).toMatchObject({filesDiscovered: 1, filesAnalyzed: 1});
});

it("keeps depth bounds local to an auxiliary branch", async () => {
  const root = await temporaryRoot();
  await mkdir(join(root, "docs", "deep"), {recursive: true});
  await mkdir(join(root, "src"));
  await writeFile(join(root, "docs", "deep", "guide.ts"), "export const guide = 1;\n", "utf8");
  await writeFile(join(root, "src", "runtime.ts"), "for (const value of values) values.includes(value);\n", "utf8");

  const result = await scan(root, {maxDepth: 1});

  expect(result.report.findings.length).toBeGreaterThan(0);
  expect(result.report.findings.every((finding) => finding.location.path === "src/runtime.ts")).toBe(true);
  expect(result.report.diagnostics).toContainEqual(expect.objectContaining({code: "source-traversal-bounded"}));
});
