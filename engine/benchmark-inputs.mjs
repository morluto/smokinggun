// Time only in-memory Session.update. Keep capture and output checks outside
// each sample and report every observation for paired comparisons.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {scanNative} from "./repository.mjs";
import {entireScanRoot, parseScanScope, parseScannerSelection} from "../dist/scan/selection.js";

const {Session} = await import(process.env.INPUT_SESSION ?? "./incremental.mjs");
const [root, extension] = process.argv.slice(2);
const scope = extension ? parseScanScope([extension]) : entireScanRoot();
assert(root && !("schemaVersion" in scope));
let files;
const capture = new Session();
try {
  await scanNative(
    root,
    {scope, selection: parseScannerSelection(["structural"])},
    {
      session: {
        update(inputs, options) {
          files = inputs;
          return capture.update(inputs, options);
        },
      },
    },
  );
} finally {
  capture.close();
}

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const input = hash(files);
const index = files.findIndex((file) => file.source.length > 1200);
assert(index >= 0, "No edit candidate in snapshot");
const {path, source} = files[index];
const output = [];
const samples = {stable: [], edited: [], fresh: []};
const session = new Session();
async function run(mode, i) {
  if (mode === "edited") files[index].source = i % 2 === 0 ? source + "\n" : source;
  if (mode === "fresh") files = files.map((file) => ({...file}));
  const start = performance.now();
  const result = await session.update(files, {workers: 2});
  const ms = performance.now() - start;
  if (mode !== "cold") assert.deepEqual(result.rescanned, mode === "edited" ? [path] : []);
  if (i >= 0) samples[mode].push(+ms.toFixed(2));
  output.push(hash([result.results, [...result.python], result.hotspots, result.callCoverage]));
}
try {
  await run("cold", -1);
  for (const mode of Object.keys(samples)) {
    for (let i = -4; i < 16; i++) await run(mode, i);
  }
  console.log(
    JSON.stringify({
      files: files.length,
      path,
      input,
      output: hash(output),
      peakHostKiB: process.resourceUsage().maxRSS,
      samples,
    }),
  );
} finally {
  session.close();
}
