import {deepStrictEqual} from "node:assert";
import {basename} from "node:path";
import {scanNative} from "./repository.mjs";
import {parseScannerSelection, entireScanRoot} from "../dist/scan/selection.js";
import {Session} from "./incremental.mjs";
const {scanRepository} = await import(process.env.REPOSITORY_ORACLE ?? "../dist/scan/repository.js");
const options = {
  selection: parseScannerSelection(["structural"]),
  scope: entireScanRoot(),
  configDigest: "a".repeat(64),
};
const reports = [];
for (const root of process.argv.slice(2)) {
  const session = new Session();
  const expected = await scanRepository(root, options);
  const oracle = expected.report.timings.durationMs;
  delete expected.report.timings;
  const times = [];
  for (let i = 0; i < 2; i++) {
    const result = await scanNative(root, options, {session});
    times.push(result.report.timings.durationMs);
    delete result.report.timings;
    deepStrictEqual(result, expected);
  }
  reports.push({
    repo: basename(root),
    sourceDigest: expected.report.sourceDigest,
    policyFindings: expected.policyFindings.length,
    oracleMs: oracle,
    nativeIndexMs: times[0],
    nativeUnchangedMs: times[1],
    equalExcludingTimings: true,
  });
}
console.log(JSON.stringify(reports, null, 2));
