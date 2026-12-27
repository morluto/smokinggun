import assert from "node:assert/strict";
import {isDeepStrictEqual} from "node:util";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {basename} from "node:path";
import {capture, scan} from "./engine.mjs";
import {Session} from "./incremental.mjs";

const {scanWithTreeSitter} = await import(process.env.ORACLE ?? "../dist/scanners/tree-sitter-structural.js");
const root = process.argv[2];
const runs = Number(process.argv[3] ?? 3);
assert(Number.isInteger(runs) && runs > 0);
const times = {};
async function measure(key, fn) {
  const start = performance.now();
  const result = await fn();
  const elapsed = Math.round((performance.now() - start) * 100) / 100;
  (times[key] ??= []).push(elapsed);
  console.error(key, elapsed);
  return result;
}
const files = await measure("capture", () => capture(root));
assert(files.length);
const hash = createHash("sha256");
for (const file of files) hash.update(JSON.stringify(file));
const summary = {
  repo: basename(root),
  revision: execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {encoding: "utf8"}).trim(),
  node: process.version,
  files: files.length,
  bytes: files.reduce((n, f) => n + Buffer.byteLength(f.source), 0),
  snapshot: hash.digest("hex"),
};
console.error(summary);
async function baseline(input) {
  const results = [];
  for (const f of input) results.push(await scanWithTreeSitter(f.path, f.source));
  return results;
}
function compare(expected, actual) {
  assert.equal(actual.length, expected.length);
  const bad = [];
  for (const [i, r] of actual.entries()) if (!isDeepStrictEqual(r, expected[i])) bad.push(i);
  if (bad.length) {
    console.error(
      bad.length,
      "differences",
      bad.slice(0, 10).map((i) => files[i].path),
    );
    assert.deepEqual(actual[bad[0]], expected[bad[0]]);
  }
}
let oracle;
for (let trial = 0; trial < runs; trial++) {
  const order = trial % 2 ? ["four", "one", "oracle"] : ["oracle", "one", "four"];
  for (const name of order) {
    const result = await measure(name, () =>
      name === "oracle" ? baseline(files) : scan(files, name === "one" ? 1 : 4),
    );
    if (!oracle) oracle = result;
    compare(oracle, result);
  }
}
const session = new Session();
const cold = await measure("index", () => session.update(files));
compare(oracle, cold.results);
const warm = await measure("unchanged", () => session.update(files));
assert.equal(warm.rescanned.length, 0);
compare(oracle, warm.results);
const index = files.findIndex(
  (f, i) => oracle[i].coverage.status === "complete" && /\.(js|ts|py)$/.test(f.path) && f.source.length > 1024,
);
assert(index >= 0);
const edited = files.slice();
const original = files[index];
const suffix = original.path.endsWith(".py")
  ? "\nfor v in seq:\n    sorted(seq)\n"
  : "\nfor (const v of seq) seq.sort();\n";
edited[index] = {path: original.path, source: original.source + suffix};
const delta = await measure("edit", () => session.update(edited));
const expected = oracle.slice();
expected[index] = (await baseline([edited[index]]))[0];
assert(expected[index].findings.length > oracle[index].findings.length);
compare(expected, delta.results);
compare(expected, await scan(edited));
console.log(
  JSON.stringify(
    {
      ...summary,
      findings: oracle.reduce((n, r) => n + r.findings.length, 0),
      partial: oracle.filter((r) => r.coverage.status === "partial").length,
      unavailable: oracle.filter((r) => r.coverage.status === "unavailable").length,
      edit: original.path,
      rescanned: delta.rescanned.length,
      mismatches: 0,
      milliseconds: times,
    },
    null,
    2,
  ),
);
