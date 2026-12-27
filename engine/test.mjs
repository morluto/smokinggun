import assert from "node:assert/strict";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {capture, scan} from "./engine.mjs";
import {Session} from "./incremental.mjs";
import {scanBloodBatch} from "../dist/scan/blood.js";
const {scanWithTreeSitter} = await import(process.env.ORACLE ?? "../dist/scanners/tree-sitter-structural.js");

async function parity(files) {
  const expected = [];
  for (const {path, source} of files) expected.push(await scanWithTreeSitter(path, source));
  const portable = await scanBloodBatch(files);
  for (const [i, {path}] of files.entries()) {
    const {coverage, findings} = portable.get(path);
    assert.deepEqual({coverage, findings}, expected[i], path);
  }
  for (const workers of [1, 4]) {
    const results = await scan(files, workers);
    for (const [i, f] of files.entries()) assert.deepEqual(results[i], expected[i], f.path);
  }
  return expected;
}

test("pinned grammar corpus and partial coverage", async () => {
  const files = await capture(fileURLToPath(new URL("../fixtures/corpus/", import.meta.url)));
  files.push(
    {path: "empty.js", source: ""},
    {path: "utf8.tsx", source: "const view = <p>ß😀</p>;\r\nfor (const x of xs) ys.find(f);"},
    {path: "broken.go", source: "package p\nfunc f() { x := new(42 + ) }"},
    {path: "broken.rs", source: 'fn f() { let x = str!["x"; }'},
    {path: "broken.py", source: "for x in xs:\n    sorted(ys)\nif ("},
  );
  const expected = await parity(files);
  for (const row of expected.slice(-3)) {
    assert.equal(row.coverage.status, "partial");
    assert.equal(row.findings.length, 0);
  }
  assert(!expected.some((r) => r.coverage.status === "unavailable"));
});

test("cross product of loop contexts, call shapes and receiver names", async () => {
  const files = [];
  for (const lang of ["js", "ts", "tsx"])
    for (const body of [
      "for (const x of input.sort()) { ACTION }",
      "input.map(/*comment*/ x => { ACTION });",
      "input.map(f, x => { ACTION });",
      "while (active) { (() => { ACTION })(); }",
      "while (active) { function later() { ACTION } }",
      "for (let x = xs.sort(); xs.includes(x); xs.sort()) { ACTION }",
      "rows.forEach(function(row){ for (const r of refs) { ACTION } });",
      "for (const x of xs) { for(const y of ys.filter(f)) { ACTION } }",
    ])
      for (const op of [
        "map.get(x)",
        "refs.find(f)",
        "arr.sort()",
        "arr.filter(f).join()",
        "x in ys",
        "a?.includes(x)",
        "xs[method]()",
        "xs.sort(); xs.sort()",
        "items.findLast(f)",
        "a.toSorted()",
        "b.reduceRight(f)",
        "sort.run()",
      ]) {
        files.push({path: "case" + files.length + "." + lang, source: body.replace("ACTION", op + ";")});
      }
  const result = await parity(files);
  assert(result.every((r) => r.coverage.status === "complete"));
  assert.equal(files.length, 288);
});

test("file-local reuse survives cycles, edits, deletions, additions and cache mutation", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const files = [
    {path: "a.ts", source: 'import "./b";'},
    {path: "b.ts", source: 'import "./a"; import "./c";'},
    {path: "c.ts", source: "export const n = 0;"},
    {path: "d.ts", source: "export const d = 0;"},
  ];
  async function check(paths) {
    const {results, rescanned} = await session.update(files);
    assert.deepEqual(rescanned, paths);
    assert.deepEqual(results, await scan(files, 1));
    results[0].coverage.status = "poisoned";
  }
  await check(files.map((f) => f.path));
  await check([]);
  files[2].source = "for (const x of xs) refs.find(f);";
  await check(["c.ts"]);
  const [c] = files.splice(2, 1);
  await check([]);
  files.push(c);
  await check(["c.ts"]);
  await assert.rejects(session.update([...files, c]), /Duplicate/);
  await assert.rejects(session.update([...files, {path: "bad.xyz", source: ""}]), /Unsupported/);
  await assert.rejects(session.update(files, {signal: AbortSignal.abort()}));
  await check([]);
});

test("Python imports do not invalidate local membership results", async (t) => {
  const files = [
    {path: "pkg/a.py", source: "from . import b"},
    {path: "pkg/b.py", source: "n = 1"},
    {path: "else.py", source: "x = 0"},
  ];
  const session = new Session();
  t.after(() => session.close());
  await session.update(files);
  files[1].source = "n = 2";
  assert.deepEqual((await session.update(files)).rescanned, ["pkg/b.py"]);
  files[1].source = "n = 3";
  assert.deepEqual((await session.update(files)).rescanned, ["pkg/b.py"]);
});

test("repository reports match through the existing snapshot pipeline, including partial coverage", async () => {
  const {scanRepository} = await import("../dist/scan/repository.js");
  const {scanNative} = await import("./repository.mjs");
  const {parseScannerSelection, entireScanRoot} = await import("../dist/scan/selection.js");
  const {mkdtemp, writeFile, rm} = await import("node:fs/promises");
  const {tmpdir} = await import("node:os");
  const {join} = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "blood-test-"));
  const options = {
    scope: entireScanRoot(),
    selection: parseScannerSelection(["structural"]),
    configDigest: "a".repeat(64),
  };
  try {
    await writeFile(join(root, "ok.js"), "rows.map(x => refs.find(f));");
    await writeFile(join(root, "bad.py"), "if (");
    const oracle = await scanRepository(root, options);
    const native = await scanNative(root, options);
    assert(oracle.report.coverage.some((r) => r.parseStatus === "partial"));
    assert(oracle.policyFindings.length);
    delete oracle.report.timings;
    delete native.report.timings;
    assert.deepEqual(native, oracle);
    await assert.rejects(scanRepository(root, {...options, structuralBatch: async () => new Map()}), /batch size/);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test("Rust script fences preserve body lines and reject damaged edits across all parsers", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const path = "script.rs";
  const script = [
    "\ufeff#!/usr/bin/env cargo",
    "----cargo",
    'description = """🚧',
    "---",
    "for x in xs { for y in ys {} }",
    '"""',
    "----",
    "fn main() { for x in xs { for y in ys {} } }",
  ].join("\r\n");
  for (const source of [
    script,
    script.replace('"\r\n----', '"\r\n-----'),
    script.replace("----cargo", "---- cargo invalid"),
    script.replace("----cargo", "   ----cargo"),
    script + " fn broken(",
    script,
  ]) {
    const files = [{path, source}];
    const {results} = await session.update(files, {workers: 1});
    const reference = await scanWithTreeSitter(path, source);
    assert.deepEqual(results[0], reference);
    assert.deepEqual((await scanBloodBatch(files)).get(path), reference);
    assert.equal(reference.coverage.status, source === script ? "complete" : "partial");
    assert.deepEqual(
      reference.findings.map((f) => f.location.startLine),
      source === script ? [8] : [],
    );
  }
});
