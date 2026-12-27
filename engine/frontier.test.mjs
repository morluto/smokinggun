import test from "node:test";
import assert from "node:assert/strict";
import {Session} from "./incremental.mjs";
import {scanWithTreeSitter} from "../dist/scanners/tree-sitter-structural.js";
import {scanPythonSemantic} from "../dist/scanners/python-semantic.js";

test("one leaf edit does not reparse its 2,096 importers", async (t) => {
  const session = new Session();
  t.after(() => session.close?.());
  const files = Array.from({length: 2096}, (_, i) => ({path: i + ".js", source: 'import "./leaf.js";'}));
  files.push({path: "leaf.js", source: "let x=1"});
  await session.update(files);
  files.at(-1).source = "let x=2";
  const update = await session.update(files);
  assert.deepEqual(update.rescanned, ["leaf.js"]);
});

test("persistent edits transfer only changed UTF-8 bytes and recover from partial parses", async (t) => {
  const session = new Session();
  t.after(() => session.close?.());
  const path = "x.py";
  const prefix = "# " + "x".repeat(20000) + "\r\n";
  let pid;
  for (const body of [
    "s='😀'",
    "s='😺'",
    "s='😺'\nif (",
    "ys=[]\nfor x in xs:\n    if x not in ys: pass",
    "",
    "ys=set()\nfor x in xs:\n    if x in ys: pass",
  ]) {
    const source = prefix + body;
    const {results, stats, python} = await session.update([{path, source}], {workers: 1});
    assert.deepEqual(results[0], await scanWithTreeSitter(path, source));
    assert.deepEqual(python.get(path), await scanPythonSemantic(path, source));
    assert.equal(stats.parses, 1);
    if (pid) {
      assert.equal(stats.pids[0], pid);
      assert.equal(stats.incremental, 1);
      assert(stats.payloadBytes < 100);
    }
    pid = stats.pids[0];
  }
});

test("a repeated call through an import and mutual recursion reaches a scan, then disappears", async (t) => {
  const session = new Session();
  t.after(() => session.close?.());
  const files = [
    {path: "a.ts", source: 'import {lookup as go} from "./b"; for(const x of xs) go(x);'},
    {
      path: "b.ts",
      source:
        "export function lookup(x){ return inner(x); } function inner(x){if(x) return lookup(x-1); return refs.find(f); }",
    },
    {path: "unrelated.ts", source: "function lookup(x){ return x; }"},
  ];
  const first = await session.update(files, {calls: true});
  assert.equal(first.hotspots.length, 1);
  assert.deepEqual(
    first.hotspots[0].chain.map((f) => f.name),
    ["lookup", "inner"],
  );
  assert.equal(first.hotspots[0].operation, "find");
  files[1].source = "export function lookup(x){return refs.has(x)}";
  const next = await session.update(files, {calls: true});
  assert.deepEqual(next.rescanned, ["b.ts"]);
  assert.deepEqual(next.hotspots, []);
});

test("Python membership is evaluated before rebinding and scoped to flow blocks", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = [
    "long_identifier_abcdefghijklmnopqrstuvwxyz_中文 = []",
    "ids = set()",
    "for x in xs:",
    "    if x in ids: pass",
    "    if x not in long_identifier_abcdefghijklmnopqrstuvwxyz_中文: pass",
    "    ids = [x in ids]",
    "    if x in ids: pass",
    "    if x:",
    "        ids = {}",
    "        if x in ids: pass",
    "    if x in ids not in unknown: pass",
    "    ids, y = pair",
    "    if x in ids: pass",
    "    def inner():",
    "        ids = dict()",
    "        if x in ids: pass",
    "    if x in ids: pass",
    "for x in xs:",
    "    if x in ids: pass",
  ].join("\n");
  const path = "scope.py";
  const {python, stats} = await session.update([{path, source}]);
  assert.equal(stats.parses, 1);
  assert.deepEqual(python.get(path), await scanPythonSemantic(path, source));
  assert.deepEqual(
    python.get(path).findings.map((f) => f.location.startLine),
    [5, 7, 11, 11, 13, 17],
  );
});

test("call analysis respects lexical shadowing, loop setup, callbacks and indexed lookups", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = [
    "const walk = (x) => refs.includes(x);",
    "function indexed(x){ return index.has(x); }",
    "for (const item of walk(xs)) indexed(item);",
    "for (const item of items) { const walk = indexed; walk(item); }",
    "for (const x of xs) { const later = () => walk(x); }",
    "items.forEach(x => walk(x));",
    "function recurse() {recurse()}",
    "while(active) recurse();",
    "for (const x of xs) unknown(x);",
  ].join("\n");
  const {hotspots, callCoverage} = await session.update([{path: "check.ts", source}], {calls: true});
  assert.deepEqual(
    hotspots.map((h) => [h.call.line, h.operation]),
    [[6, "includes"]],
  );
  assert(callCoverage.unresolved > 0);
});

test("eviction, failed batches and cancellation cannot corrupt a retained source", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const run = (files) => session.update(files, {workers: 1});
  const file = {path: "keep.js", source: "rows.map(x=>ys.includes(x))"};
  await run([file]);
  const other = Array.from({length: 18}, (_, i) => ({path: "x" + i + ".ts", source: "let a=0"}));
  await run([file, ...other]);
  const edited = {...file, source: "for(const x of xs) ys.sort()"};
  const after = await run([edited, ...other]);
  assert.equal(after.stats.incremental, 0);
  assert.deepEqual(after.results[0], await scanWithTreeSitter(edited.path, edited.source));
  await assert.rejects(run([file, {path: "bad.xyz", source: ""}]), /Unsupported/);
  assert.equal((await run([edited])).stats.parses, 0);
  const controller = new AbortController();
  const pending = session.update([file], {signal: controller.signal});
  controller.abort();
  await assert.rejects(pending);
  assert.deepEqual((await run([file])).results[0], await scanWithTreeSitter(file.path, file.source));
});

test("shared Python and Python-only repository reports preserve diagnostics and policy results", async (t) => {
  const {mkdtemp, writeFile, rm} = await import("node:fs/promises");
  const {tmpdir} = await import("node:os");
  const {join} = await import("node:path");
  const {scanNative} = await import("./repository.mjs");
  const {scanRepository} = await import("../dist/scan/repository.js");
  const {parseScannerSelection, entireScanRoot} = await import("../dist/scan/selection.js");
  const root = await mkdtemp(join(tmpdir(), "blood-py-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  await writeFile(join(root, "check.py"), "keys=[]\nfor x in xs:\n    if x not in keys: pass\n");
  await writeFile(join(root, "bad.py"), "if (");
  await writeFile(join(root, "other.ts"), "xs.map(x=>ys.find(f));");
  for (const selection of [["structural", "python"], ["python"]]) {
    const options = {
      selection: parseScannerSelection(selection),
      scope: entireScanRoot(),
      configDigest: "d".repeat(64),
    };
    const expected = await scanRepository(root, options);
    const actual = await scanNative(root, options);
    assert(expected.policyFindings.some((f) => f.scanner === "smokinggun.python-semantic"));
    delete expected.report.timings;
    delete actual.report.timings;
    assert.deepEqual(actual, expected);
  }
});
