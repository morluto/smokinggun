import {resolve} from "node:path";
import type ts from "typescript";
import {expect, it} from "vitest";
import {prepareSnapshotTypeScriptAnalysis, type TypeScriptSourceInput} from "./index.js";

it("reuses an unchanged importer but resolves its missing, added and edited dependency afresh", () => {
  const root = resolve("snapshot");
  const cache = new WeakMap<TypeScriptSourceInput, ts.SourceFile>();
  const caller = {path: "caller.ts", text: 'import {lookup} from "./lib.js"; export const result: number = lookup();'};
  const lib = {path: "lib.ts", text: "export function lookup(){ return 1 }"};
  function check(inputs: TypeScriptSourceInput[], expected: number[]) {
    const analysis = prepareSnapshotTypeScriptAnalysis(root, inputs, cache);
    if (analysis._tag !== "PreparedTypeScriptAnalysis") throw new Error("Missing program");
    const file = analysis.program.getSourceFile(resolve(root, caller.path))!;
    expect(analysis.program.getSemanticDiagnostics(file).map((d) => d.code)).toEqual(expected);
    return file;
  }
  const original = check([caller], [2307]);
  expect(check([caller, lib], []) === original).toBe(true);
  lib.text = 'export function lookup(){ return "changed" }';
  expect(check([caller, lib], [2322]) === original).toBe(true);
  expect(check([caller], [2307]) === original).toBe(true);
});
