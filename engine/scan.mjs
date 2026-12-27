import {createHash} from "node:crypto";
import {entireScanRoot, parseScannerSelection} from "../dist/scan/selection.js";
import {scanNative} from "./repository.mjs";

const root = process.argv[2];
if (!root) throw new Error("Usage: node engine/scan.mjs ROOT [WORKERS]");
const {report} = await scanNative(
  root,
  {
    scope: entireScanRoot(),
    selection: parseScannerSelection(["structural"]),
    configDigest: createHash("sha256").update("blood-engine:structural:runtime:v1").digest("hex"),
  },
  {workers: Number(process.argv[3] ?? 4)},
);
console.log(JSON.stringify(report));
if (report.coverage.some((entry) => entry.parseStatus !== "complete")) process.exitCode = 3;
