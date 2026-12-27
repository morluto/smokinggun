// Time Session.update on the captured runtime profile, including graph worker
// startup. Discovery, the initial structural scan and output checks are excluded.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {basename} from "node:path";
import {scanNative} from "./repository.mjs";
import {entireScanRoot, parseScannerSelection} from "../dist/scan/selection.js";
const {Session} = await import(process.env.CALL_SESSION ?? "./incremental.mjs");
const [root, path, rounds = "3", refreshes = "1"] = process.argv.slice(2);
assert(root && path && Number.isInteger(+rounds) && +rounds >= 0 && Number.isInteger(+refreshes) && +refreshes >= 1);
const session = new Session();
const revision = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {encoding: "utf8"}).trim();
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
let snapshot;
try {
  const {report} = await scanNative(
    root,
    {scope: entireScanRoot(), selection: parseScannerSelection(["structural", "python"]), configDigest: "a".repeat(64)},
    {
      session: {
        update(files, opts) {
          snapshot = files;
          return session.update(files, opts);
        },
      },
    },
  );
  const file = snapshot.find((f) => f.path === path);
  assert(file, "Edit path must be in the selected snapshot");
  const source = file.source;
  // Toggle a real graph edge in the selected file. The probe is source text
  // for the scanner and is never evaluated or written into the checkout.
  const probe = (expensive) =>
    path.endsWith(".py")
      ? `\ndef __sgProbe(rows): return ${expensive ? "sorted" : "tuple"}(rows)\nfor row in rows: __sgProbe(rows)\n`
      : `\n;function __sgProbe(rows){return rows.${expensive ? "includes" : "has"}(0)}\nfor(const row of rows)__sgProbe(rows);\n`;
  const samples = [];
  const first = -1 - Number(refreshes);
  for (let i = first; i < +rounds; i++) {
    if (i >= 0) file.source = source + probe(i % 2 === 0);
    const begin = performance.now();
    const {results, python, hotspots, callCoverage, stats} = await session.update(snapshot, {calls: true});
    const ms = Math.round(performance.now() - begin);
    assert.equal(
      hotspots.some((h) => h.call.path === path && h.chain[0].name === "__sgProbe"),
      i >= 0 && i % 2 === 0,
    );
    const sample = {
      phase: i === first ? "graph" : i < 0 ? "unchanged" : "edit",
      ms,
      peakHostKiB: process.resourceUsage().maxRSS,
      parses: stats.parses,
      graphFiles: stats.graphFiles,
      graphBytes: stats.graphBytes,
      graphTransfers: stats.graphTransfers,
      chains: hotspots.length,
      digest: digest([results, [...python], hotspots, callCoverage]),
    };
    console.error(basename(root), sample.phase, ms, stats.parses, stats.graphFiles);
    samples.push(sample);
  }
  const run = {
    repo: basename(root),
    revision,
    path,
    sourceDigest: report.sourceDigest,
    files: snapshot.length,
    node: process.version,
    samples,
  };
  if (process.env.CALL_EXPECTED) {
    const before = JSON.parse(readFileSync(process.env.CALL_EXPECTED, "utf8"));
    const outputs = ({revision, path, sourceDigest, files, samples}) => ({
      revision,
      path,
      sourceDigest,
      files,
      samples: samples.map(({phase, digest}) => ({phase, digest})),
    });
    assert.deepEqual(outputs(run), outputs(before));
  }
  console.log(JSON.stringify(run, null, 2));
} finally {
  session.close();
}
