import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {capture} from "./engine.mjs";
import {Session} from "./incremental.mjs";
const {Session: Baseline} = await import(process.env.BASELINE_SESSION);
const {scanPythonSemantic} = await import(process.env.PYTHON_ORACLE ?? "../dist/scanners/python-semantic.js");
const {scanWithTreeSitter} = await import(process.env.ORACLE ?? "../dist/scanners/tree-sitter-structural.js");
const root = process.argv[2];
const files = await capture(root);
const hash = createHash("sha256");
for (const file of files) hash.update(JSON.stringify(file));
const i = files.findIndex((f) => f.path === "django/apps/config.py");
assert(i >= 0);
const path = files[i].path;
const orig = files[i].source;
const summary = {
  node: process.version,
  revision: execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {encoding: "utf8"}).trim(),
  snapshot: hash.digest("hex"),
  files: files.length,
  path,
};
const expected = [],
  py = new Map();
for (const f of files) {
  expected.push(await scanWithTreeSitter(f.path, f.source));
  if (f.path.endsWith(".py")) py.set(f.path, await scanPythonSemantic(f.path, f.source));
}
summary.pythonFiles = py.size;
summary.pythonFindings = [...py.values()].reduce((n, r) => n + r.findings.length, 0);
const changes = ["", "", ...Array.from({length: 5}, (_, j) => "\nfor item in seq:\n    sorted(seq) # " + j + "\n")];
const oracles = [];
for (const change of changes)
  oracles.push([await scanWithTreeSitter(path, orig + change), await scanPythonSemantic(path, orig + change)]);
for (const [name, session] of [
  ["baseline", new Baseline()],
  ["native", new Session()],
]) {
  const timings = [];
  for (const [j, change] of changes.entries()) {
    files[i] = {path, source: orig + change};
    const byPath = new Map(files.map((f) => [f.path, f.source]));
    const start = performance.now();
    const r = await session.update(files);
    const elapsed = performance.now() - start;
    const payloadBytes = r.stats?.payloadBytes ?? r.rescanned.reduce((n, p) => n + Buffer.byteLength(byPath.get(p)), 0);
    expected[i] = oracles[j][0];
    py.set(path, oracles[j][1]);
    assert.deepEqual(r.results, expected);
    if (name === "native") {
      assert.deepEqual(r.python, py);
      assert.equal(r.stats.parses, j === 0 ? files.length : j === 1 ? 0 : 1);
      if (j > 2) {
        assert.equal(r.stats.incremental, 1);
        assert.equal(payloadBytes, 1);
      }
    }
    timings.push({
      ms: Math.round(elapsed * 100) / 100,
      files: r.rescanned.length,
      payloadBytes,
      incremental: r.stats?.incremental ?? 0,
    });
  }
  session.close?.();
  summary[name] = timings;
}
console.log(JSON.stringify({...summary, mismatches: 0}, null, 2));
