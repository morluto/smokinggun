import {createHash} from "node:crypto";
import {parseArgs} from "node:util";
import {entireScanRoot, parseScannerSelection} from "../dist/scan/selection.js";
import {scanNative} from "./repository.mjs";

const {positionals, values} = parseArgs({
  allowPositionals: true,
  options: {python: {type: "boolean"}, calls: {type: "boolean"}},
});
const [root, workers] = positionals;
if (!root || positionals.length > 2) throw new Error("Usage: node engine/scan.mjs ROOT [WORKERS] [--python] [--calls]");
const scanners = values.python ? ["structural", "python-semantic"] : ["structural"];
const {report, hotspots, callCoverage} = await scanNative(
  root,
  {
    scope: entireScanRoot(),
    selection: parseScannerSelection(scanners),
    configDigest: createHash("sha256")
      .update("blood-engine:" + scanners.join(",") + ":runtime:v1")
      .digest("hex"),
  },
  {workers: Number(workers ?? 4), calls: values.calls},
);
console.log(JSON.stringify(values.calls ? {report, hotspots, callCoverage} : report));
if (
  report.coverage.some((entry) => entry.parseStatus !== "complete") ||
  callCoverage?.skippedSyntax.length ||
  callCoverage?.skippedOversize.length
)
  process.exitCode = 3;
