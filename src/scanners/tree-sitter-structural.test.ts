import {expect, it} from "vitest";
import {scanWithTreeSitter} from "./tree-sitter-structural.js";
import {scanPythonSemantic} from "./python-semantic.js";
import {scanTypeScriptSnapshotSynchronously} from "./typescript-semantic.js";

it("counts repeated tests, updates and nested iterables but excludes setup in both TS passes", async () => {
  const text = [
    "for (const x of xs.sort()) {}",
    "for (let x = xs.sort(); xs.includes(x); xs.sort()) {",
    "  for (const y of ys.sort()) {}",
    "}",
  ].join("\n");
  const path = "loop.ts";
  const structural = await scanWithTreeSitter(path, text);
  expect(structural.coverage.status).toBe("complete");
  expect(structural.findings.map((f) => [f.location.startLine, f.ruleId])).toEqual([
    [2, "membership-in-loop"],
    [2, "sort-in-loop"],
    [3, "nested-or-callback-loop"],
    [3, "sort-in-loop"],
  ]);
  const semantic = scanTypeScriptSnapshotSynchronously(process.cwd(), [{path, text}]);
  expect(semantic.findings.map((f) => f.location.startLine)).toEqual([2, 2, 3]);
});

it("checks the invoked method and reports membership only at its own expression", async () => {
  const result = await scanWithTreeSitter(
    "loop.js",
    [
      "for (const x of xs) {",
      "  map.get(x);",
      "  sort.run();",
      "  xs.filter(f)",
      "    .join(',');",
      "  const ok = ready &&",
      "    (x in items);",
      "}",
    ].join("\n"),
  );
  expect(result.coverage.status).toBe("complete");
  expect(result.findings.map((f) => [f.location.startLine, f.ruleId])).toEqual([
    [4, "repeated-scan"],
    [7, "membership-in-loop"],
  ]);
});

it("recognizes negated Python membership and excludes loop setup and else", async () => {
  const source = [
    "ys = []",
    "for x in sorted(xs):",
    "    if x not in ys: pass",
    "else:",
    "    sorted(ys)",
    "    print(x in ys)",
    "while x not in ys: break",
  ].join("\n");
  for (const scan of [scanWithTreeSitter, scanPythonSemantic]) {
    const result = await scan("loop.py", source);
    expect(result.coverage.status).toBe("complete");
    expect(result.findings.map((f) => f.location.startLine)).toEqual([3, 7]);
  }
});

it("finds scans in inline iteration callbacks without charging deferred functions or thisArg", async () => {
  const text = [
    "rows.map(/* project */ row => refs.find(ref => ref.id === row.id));",
    "rows.forEach(function(row) { refs.includes(row); });",
    "rows.map(row => index.has(row), () => refs.sort());",
    "for (const row of rows) {",
    "  function later() { refs.sort(); }",
    "  const task = () => refs.includes(row);",
    "  (() => refs.sort())();",
    "  (function () { refs.sort(); }).call(this);",
    "  (() => refs.sort()).apply(null, []);",
    "  const bound = (() => refs.sort()).bind(null);",
    "  class C { [refs.sort().join()]() { refs.sort(); } }",
    "  const obj = { [refs.sort().join()]() { refs.sort(); } };",
    "}",
  ].join("\n");
  const path = "callbacks.ts";
  const structural = await scanWithTreeSitter(path, text);
  expect(structural.coverage.status).toBe("complete");
  const semantic = scanTypeScriptSnapshotSynchronously(process.cwd(), [{path, text}]);
  for (const result of [structural, semantic]) {
    expect(result.findings.map((f) => f.location.startLine)).toEqual([1, 2, 7, 8, 9, 11, 12]);
  }
});

it("looks through type-only wrappers on callbacks and immediate invocations", async () => {
  const text = [
    "rows.map((row => refs.includes(row)) as Handler);",
    "rows.filter((row => refs.includes(row)) satisfies Handler);",
    "rows.map((row => refs.includes(row))!);",
    "rows.map(<Handler>(row => refs.includes(row)));",
    "for (const row of rows) {",
    "  ((() => refs.sort()) as Task)();",
    "  const later = (() => refs.sort()) as Task;",
    "  (function* (x = refs.includes(row)) {",
    "    refs.sort();",
    "  })();",
    "}",
  ].join("\n");
  const path = "wrapped.ts";
  const structural = await scanWithTreeSitter(path, text);
  expect(structural.coverage.status).toBe("complete");
  const semantic = scanTypeScriptSnapshotSynchronously(process.cwd(), [{path, text}]);
  for (const result of [structural, semantic]) {
    expect(result.findings.map((f) => f.location.startLine)).toEqual([1, 2, 3, 4, 6, 8]);
  }
});

it("uses the C# generic method name and ignores type argument names", async () => {
  const result = await scanWithTreeSitter(
    "test.cs",
    [
      "class C { void M() { foreach (var row in rows) {",
      "  Enumerable.Contains<Item>(items, row);",
      "  Factory.Create<Sort>();",
      "} } }",
    ].join("\n"),
  );
  expect(result.coverage.status).toBe("complete");
  expect(result.findings.map((f) => [f.location.startLine, f.ruleId])).toEqual([[2, "membership-in-loop"]]);
});

it("evaluates method and parameter decorators when the class is defined", async () => {
  const path = "decorators.ts";
  const text = [
    "for (const row of rows) { class C {",
    "  @decorate(refs.sort())",
    "  method(@decorate(refs.includes(row)) x = refs.sort()) {",
    "    refs.sort();",
    "  }",
    "} }",
  ].join("\n");
  const structural = await scanWithTreeSitter(path, text);
  expect(structural.coverage.status).toBe("complete");
  const semantic = scanTypeScriptSnapshotSynchronously(process.cwd(), [{path, text}]);
  for (const result of [structural, semantic]) {
    expect(result.findings.map((f) => f.location.startLine)).toEqual([2, 3]);
  }
});

it("distinguishes direct constructors and borrowed methods from deferred arguments and receiver names", async () => {
  const path = "forwarded.ts";
  const text = [
    "for (const row of rows) {",
    "  new (function () { refs.sort(); })();",
    "  new Task(function () { refs.sort(); });",
    "  Array.prototype.includes.call(items, row);",
    "  Array.prototype.sort.apply(items, []);",
    "  Array.prototype.map.call(other, project);",
    "  sort.run.call(items);",
    "  items.filter.bind(items);",
    "  (Array.prototype.includes).call(items, row);",
    "  (Array.prototype.sort as Sorter).apply(words, []);",
    "}",
    "export {}; declare global { interface Array<T> {length: number} }",
    "declare const items: number[], words: string[], other: number;",
  ].join("\n");
  const structural = await scanWithTreeSitter(path, text);
  expect(structural.coverage.status).toBe("complete");
  expect(structural.findings.map((f) => [f.location.startLine, f.ruleId])).toEqual([
    [2, "sort-in-loop"],
    [4, "membership-in-loop"],
    [5, "sort-in-loop"],
    [6, "repeated-scan"],
    [9, "membership-in-loop"],
    [10, "sort-in-loop"],
  ]);
  const semantic = scanTypeScriptSnapshotSynchronously(process.cwd(), [{path, text}]);
  expect(semantic.findings.map((f) => f.location.startLine)).toEqual([2, 4, 5, 6, 9, 10]);
  expect(semantic.findings.slice(1).map((f) => [f.confidence, f.assumptions[0]])).toEqual([
    ["type-informed", "receiver type: number[]"],
    ["type-informed", "receiver type: number[]"],
    ["candidate", "receiver type was unknown"],
    ["type-informed", "receiver type: number[]"],
    ["type-informed", "receiver type: string[]"],
  ]);
});
