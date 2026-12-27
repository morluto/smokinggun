// Run each sample in a fresh host. Include startup, discovery, serialization
// and pipe transfer. Check the entire report and graph outside timed regions.
import {deepStrictEqual} from "node:assert";
import {spawnSync} from "node:child_process";
import {basename} from "node:path";
import {fileURLToPath} from "node:url";
const cli = fileURLToPath(new URL("./scan.mjs", import.meta.url));
const results = [];
for (const root of process.argv.slice(2)) {
  const baselineMs = [],
    callsMs = [];
  let expected, graph;
  for (let i = 0; i < 3; i++) {
    for (const calls of i % 2 ? [true, false] : [false, true]) {
      const start = performance.now();
      const child = spawnSync(
        process.execPath,
        ["--max-old-space-size=6144", cli, root, "4", "--python", ...(calls ? ["--calls"] : [])],
        {maxBuffer: 128 * 1024 * 1024},
      );
      (calls ? callsMs : baselineMs).push(Math.round(performance.now() - start));
      if (![0, 3].includes(child.status))
        throw child.error ?? new Error(child.stderr.toString() || String(child.signal));
      const data = JSON.parse(child.stdout);
      const report = calls ? data.report : data;
      delete report.timings;
      expected ??= report;
      deepStrictEqual(report, expected);
      if (calls) {
        const observed = {hotspots: data.hotspots, callCoverage: data.callCoverage};
        graph ??= observed;
        deepStrictEqual(observed, graph);
      }
    }
  }
  const {hotspots, callCoverage} = graph;
  results.push({
    repo: basename(root),
    sourceDigest: expected.sourceDigest,
    baselineMs,
    callsMs,
    callCoverage,
    candidates: hotspots.length,
    methodChains: hotspots.filter((h) => h.chain.some((fn) => fn.dispatch)).length,
    polymorphicChains: hotspots.filter((h) => h.chain.some((fn) => fn.dispatch?.candidates > 1)).length,
    pythonCandidates: hotspots.filter((h) => h.call.path.endsWith(".py")).length,
    example:
      hotspots.find((h) => h.chain.some((fn) => fn.dispatch?.kind === "self")) ??
      hotspots.find((h) => h.chain.some((fn) => fn.dispatch)),
  });
}
console.log(JSON.stringify(results, null, 2));
