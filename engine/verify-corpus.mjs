import {capture} from "./engine.mjs";
const {scanWithTreeSitter} = await import(process.env.ORACLE ?? "../dist/scanners/tree-sitter-structural.js");
const {scanPythonSemantic} = await import(process.env.PYTHON_ORACLE ?? "../dist/scanners/python-semantic.js");
import {Session} from "./incremental.mjs";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import assert from "node:assert/strict";
const reports = [];
for (const root of process.argv.slice(2)) {
  const files = await capture(root);
  const hash = createHash("sha256");
  for (const f of files) hash.update(JSON.stringify(f));
  const session = new Session();
  const {results, python, stats} = await session.update(files);
  session.close();
  console.error(root, stats);
  for (const [i, f] of files.entries()) {
    assert.deepEqual(results[i], await scanWithTreeSitter(f.path, f.source), f.path);
    if (f.path.endsWith(".py"))
      assert.deepEqual(python.get(f.path), await scanPythonSemantic(f.path, f.source), f.path);
  }
  reports.push({
    repo: root.split("/").at(-1),
    revision: execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {encoding: "utf8"}).trim(),
    snapshot: hash.digest("hex"),
    files: files.length,
    pythonFiles: python.size,
    findings: results.reduce((n, r) => n + r.findings.length, 0),
    partial: results.filter((r) => r.coverage.status === "partial").length,
    mismatches: 0,
  });
}
console.log(JSON.stringify(reports, null, 2));
