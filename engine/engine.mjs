import {execFile} from "node:child_process";
import {readdir, readFile} from "node:fs/promises";
import {join, posix} from "node:path";
import {fileURLToPath} from "node:url";
import {grammarLanguageForPath} from "../dist/parsers/tree-sitter-runtime.js";
import {structuralFinding} from "../dist/scanners/structural-finding.js";

const worker = fileURLToPath(new URL("./build/worker", import.meta.url));
const rules = [null, "nested-or-callback-loop", "sort-in-loop", "repeated-scan", "membership-in-loop"];

// Standalone benchmark discovery only. Production callers pass their own selected snapshots.
export async function capture(root) {
  const files = [];
  async function walk(dir) {
    for (const item of await readdir(join(root, dir), {withFileTypes: true})) {
      const path = posix.join(dir, item.name);
      if (item.isDirectory() && item.name !== ".git" && item.name !== "node_modules") await walk(path);
      if (item.isFile() && grammarLanguageForPath(path)) files.push(path);
    }
  }
  await walk("");
  files.sort();
  const snapshot = [];
  for (let i = 0; i < files.length; i += 32) {
    snapshot.push(
      ...(await Promise.all(
        files.slice(i, i + 32).map(async (path) => ({path, source: await readFile(join(root, path), "utf8")})),
      )),
    );
  }
  return snapshot;
}

function run(batch, signal) {
  const frames = [];
  for (const {path, source} of batch) {
    const lang = grammarLanguageForPath(path);
    if (!lang) throw new Error("Unsupported grammar for " + path);
    const size = Buffer.byteLength(source);
    if (size > 64 * 1024 * 1024) throw new Error("Worker input too large: " + path);
    frames.push(Buffer.from((lang === "csharp" ? "c_sharp" : lang) + " " + size + "\n"), Buffer.from(source));
  }
  return new Promise((resolve, reject) => {
    const child = execFile(
      worker,
      [],
      {signal, timeout: 120000, maxBuffer: 64 * 1024 * 1024, encoding: "utf8"},
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
    child.stdin.on("error", reject);
    child.stdin.end(Buffer.concat(frames));
  });
}

function decode(files, output) {
  const results = [];
  let found = new Map();
  for (const line of output.trimEnd().split("\n")) {
    const file = files[results.length];
    if (!file) throw new Error("Extra worker output");
    if (line === "=1" || line === "=2") {
      const language = grammarLanguageForPath(file.path);
      if (line === "=2" && found.size) throw new Error("Partial tree returned findings");
      const coverage =
        line === "=1"
          ? {language, status: "complete"}
          : {language, status: "partial", error: "The grammar reported one or more syntax errors."};
      results.push({coverage, findings: [...found.values()]});
      found = new Map();
    } else {
      const match = /^([1-4]) ([1-9]\d*)$/.exec(line);
      if (!match) throw new Error("Invalid worker response");
      if (!found.has(line)) found.set(line, structuralFinding(file.path, Number(match[2]), rules[match[1]]));
    }
  }
  if (results.length !== files.length || found.size) throw new Error("Incomplete worker output");
  return results;
}

export async function scan(files, workers = 4, signal) {
  if (!Number.isInteger(workers) || workers < 1 || workers > 32) throw new RangeError("Expected 1–32 workers");
  signal?.throwIfAborted();
  const bins = Array.from({length: Math.min(files.length, workers)}, () => ({size: 0, indices: []}));
  const results = Array.from({length: files.length});
  for (const index of [...files.keys()].sort((a, b) => files[b].source.length - files[a].source.length)) {
    const bin = bins.reduce((a, b) => (a.size <= b.size ? a : b));
    bin.indices.push(index);
    bin.size += files[index].source.length + 1;
  }
  await Promise.all(
    bins.map(async ({indices}) => {
      const batch = indices.map((i) => files[i]);
      const output = decode(batch, await run(batch, signal));
      indices.forEach((index, i) => (results[index] = output[i]));
    }),
  );
  return results;
}
