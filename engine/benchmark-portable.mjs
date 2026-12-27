// Use fresh processes to isolate parser caches, compiler heaps and peak RSS.
// Only the scanner modules from two trusted SmokingGun builds are executed.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {basename, resolve} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

const [baseline, ...roots] = process.argv.slice(2);
const self = fileURLToPath(import.meta.url);
if (baseline === "--one") {
  const [base, path] = roots;
  const {scanWithTreeSitter} = await import(pathToFileURL(resolve(base, "dist/scanners/tree-sitter-structural.js")));
  console.log(JSON.stringify(await scanWithTreeSitter(path, readFileSync(0, "utf8"))));
} else if (baseline === "--measure") {
  const [base, root, isolated] = roots;
  const load = (name) => import(pathToFileURL(resolve(base, "dist/scan", name + ".js")));
  const {scanRepository} = await load("repository");
  const {parseScannerSelection, entireScanRoot} = await load("selection");
  const options = {
    scope: entireScanRoot(),
    selection: parseScannerSelection(["structural", "python"]),
    configDigest: "a".repeat(64),
  };
  // The previous Swift scanner can leak raw-string state between files.
  // Replay each structural input in a new reference process as an independent
  // check. This mode is for correctness only and includes process startup.
  if (isolated)
    options.structuralBatch = async (files) =>
      new Map(
        files.map(({path, source}) => [
          path,
          JSON.parse(
            execFileSync(process.execPath, [...process.execArgv, self, "--one", base, path], {
              input: source,
              encoding: "utf8",
              maxBuffer: 64 * 1024 * 1024,
            }),
          ),
        ]),
      );
  const start = performance.now();
  const data = await scanRepository(root, options);
  const ms = Math.round(performance.now() - start);
  delete data.report.timings;
  console.log(
    JSON.stringify({
      ms,
      peakKiB: process.resourceUsage().maxRSS,
      sourceDigest: data.report.sourceDigest,
      files: data.report.coverage[0].filesDiscovered,
      findings: data.policyFindings.length,
      digest: createHash("sha256").update(JSON.stringify(data)).digest("hex"),
    }),
  );
} else {
  assert(baseline && roots.length, "Pass a built reference checkout and target repositories");
  const revision = (dir) => execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {encoding: "utf8"}).trim();
  const measure = (base, root, ...flags) =>
    JSON.parse(
      execFileSync(process.execPath, [...process.execArgv, self, "--measure", base, root, ...flags], {
        encoding: "utf8",
      }),
    );
  const candidate = resolve(import.meta.dirname, "..");
  const candidateFirst = process.env.BLOOD_FIRST === "1";
  for (const root of roots) {
    const first = measure(candidateFirst ? candidate : baseline, root);
    const second = measure(candidateFirst ? baseline : candidate, root);
    const [before, blood] = candidateFirst ? [second, first] : [first, second];
    const isolated = process.env.ISOLATE_REFERENCE === "1" ? measure(baseline, root, "isolated") : undefined;
    console.log(
      JSON.stringify({
        repo: basename(root),
        revision: revision(root),
        baseline: revision(baseline),
        node: process.version,
        flags: process.execArgv,
        candidateFirst,
        before,
        blood,
        isolated,
      }),
    );
    assert.equal(blood.digest, (isolated ?? before).digest, root);
  }
}
