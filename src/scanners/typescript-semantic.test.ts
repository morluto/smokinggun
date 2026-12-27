import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {resolve} from "node:path";
import {expect, it, onTestFinished} from "vitest";
import {prepareTypeScriptAnalysis} from "../context/index.js";
import {scanTypeScript, scanTypeScriptSnapshot} from "./typescript-semantic.js";

it("records compiler-backed context and typed collection findings", async () => {
  const root = resolve("fixtures/corpus/typescript");
  const file = resolve(root, "nested-scan.ts");
  const result = await scanTypeScript(root, [file]);
  expect(result.state).toBe("complete");
  expect(result.index?.coverage.filesIndexed).toBe(1);
  expect(result.index?.definitions.some((definition) => definition.name === "collect")).toBe(true);
  expect(result.findings.some((finding) => finding.confidence === "type-informed")).toBe(true);
});

it("represents a source set without TypeScript files as unavailable before compiler analysis", async () => {
  const root = resolve("fixtures/corpus/python");
  const result = await scanTypeScript(root, [resolve(root, "membership-in-loop.py")]);
  expect(result).toEqual({state: "unavailable", diagnostics: [], findings: []});
});

it("admits mixed-case TypeScript roots without opening arbitrary reference files", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "sg-ts-case-"));
  onTestFinished(() => rm(root, {recursive: true, force: true}));
  const file = resolve(root, "input.CtS");
  const other = resolve(root, "other.txt");
  await writeFile(file, '/// <reference path="./other.txt" />\nexport const x = 1;');
  await writeFile(other, "declare const unrelated: number;");
  const analysis = prepareTypeScriptAnalysis([file, other]);
  if (analysis._tag !== "PreparedTypeScriptAnalysis") throw new Error("Missing program");
  expect(analysis.program.getSourceFile(file)).toBeDefined();
  expect(analysis.program.getSourceFile(other)).toBeUndefined();
});

it("uses captured text and reports missing project context as partial", async () => {
  const root = resolve("fixtures/corpus/typescript");
  const result = await scanTypeScriptSnapshot(root, [
    {
      path: "captured.MTS",
      text: "export function captured(values: string[]) { for (const value of values) values.includes(value); }",
    },
  ]);
  expect(result.state).toBe("partial");
  expect(result.index?.files).toEqual(["captured.MTS"]);
  expect(result.index?.definitions.some((definition) => definition.name === "captured")).toBe(true);
  expect(result.findings).toContainEqual(
    expect.objectContaining({location: expect.objectContaining({path: "captured.MTS"})}),
  );
  expect(result.diagnostics).toContainEqual(expect.objectContaining({code: "typescript-project-context-partial"}));
});
