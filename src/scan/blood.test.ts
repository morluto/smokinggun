import {readdir, readFile} from "node:fs/promises";
import {basename, join} from "node:path";
import {expect, it} from "vitest";
import {scanPythonSemantic as referencePython} from "../scanners/python-semantic.js";
import {scanWithTreeSitter} from "../scanners/tree-sitter-structural.js";
import {scanBloodBatch, scanPythonSemantic} from "./blood.js";

it("preserves ordered findings and parser coverage across every pinned grammar", async () => {
  const corpus = "fixtures/corpus";
  const files = [
    {path: "utf8.tsx", source: "const view = <p>ß😀</p>;\r\nfor (const x of xs) ys.find(f);"},
    {path: "broken.py", source: "for x in xs:\n    sorted(ys)\nif ("},
    {path: "names.py", source: "ys = []\nfor x in xs:\n    if x in ys or x in ys: pass"},
    {path: "empty.js", source: ""},
    {path: "bang.swift", source: "func check() { for x in xs { try! f(x) } }"},
  ];
  for (const entry of await readdir(corpus, {recursive: true, withFileTypes: true})) {
    if (entry.isFile() && !entry.name.endsWith(".json")) {
      const path = join(entry.parentPath, entry.name);
      files.push({path, source: await readFile(path, "utf8")});
    }
  }
  const captured = files.map((file) => ({...file}));
  const pending = scanBloodBatch(captured);
  captured[0]!.source = "";
  captured.reverse();
  const results = await pending;
  expect([...results.keys()]).toEqual(files.map(({path}) => path));
  expect(new Set(Array.from(results.values(), (r) => r.coverage.language)).size).toBe(14);
  for (const {path, source} of files) {
    // Loading the old Swift lexer into each test runner can exhaust the
    // optimizer heap. Pin its independent results here. The engine suite
    // also runs the full reference comparison with V8 baseline compilation.
    if (path.endsWith(".swift")) {
      const row = results.get(path)!;
      expect(row.coverage).toEqual({language: "swift", status: "complete"});
      expect(row.findings.map((f) => [f.ruleId, f.location.startLine])).toEqual(
        basename(path) === "Positive.swift" ? [["membership-in-loop", 3]] : [],
      );
      continue;
    }
    const structural = await scanWithTreeSitter(path, source);
    const python = path.endsWith(".py") ? {python: await referencePython(path, source)} : {};
    expect(results.get(path), path).toEqual({...structural, ...python});
  }
});

it("hides class bindings from nested Python scopes but not from the class body", async () => {
  const path = "classes.py";
  const source = [
    "keys = []",
    "class Index:",
    "    keys = set()",
    "    every = [x in keys for x in rows]",
    "    for x in rows:",
    "        if x in keys: pass",
    "        def add(self, known=x in keys): pass",
    "    def check(self):",
    "        for x in rows:",
    "            if x in keys: pass",
  ].join("\n");
  const result = await scanPythonSemantic(path, source);
  expect(result.findings.map((f) => [f.location.startLine, f.confidence])).toEqual([
    [4, "type-informed"],
    [10, "type-informed"],
  ]);
  expect(result).toEqual(await referencePython(path, source));
});

it("cancels a running batch without poisoning the next Python scan", async () => {
  const file = {path: "x.py", source: "for x in xs:\n    if x in ys: pass\n"};
  const stop = new AbortController();
  const pending = scanBloodBatch([file], stop.signal);
  setImmediate(() => stop.abort(new Error("cancel scan")));
  await expect(pending).rejects.toThrow("cancel scan");
  await expect(scanPythonSemantic(file.path, file.source)).resolves.toEqual(
    await referencePython(file.path, file.source),
  );
});

it("does not carry Swift raw string state into the next file", async () => {
  const source = "let z = #filePath\nfor x in xs { for y in ys {} }";
  const rows = await scanBloodBatch([
    {path: "first.swift", source},
    {path: "raw.swift", source: 'let y = #"a \\#(x)"#'},
    {path: "last.swift", source},
  ]);
  for (const row of rows.values()) expect(row.coverage.status).toBe("complete");
  for (const path of ["first.swift", "last.swift"]) {
    expect(rows.get(path)?.findings.map((f) => [f.ruleId, f.location.startLine])).toEqual([
      ["nested-or-callback-loop", 2],
    ]);
  }
});
