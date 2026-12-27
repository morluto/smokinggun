import {loadBloodModule} from "../../engine/load-worker.mjs";
import {availableParallelism} from "node:os";
import {Worker} from "node:worker_threads";
import {grammarLanguageForPath} from "../source-languages.js";
import type {ParseCoverage} from "../parsers/tree-sitter-runtime.js";
import {
  pythonMembershipFinding,
  pythonResult,
  type PythonSemanticResult,
  scanPythonSemantic as referencePython,
} from "../scanners/python-semantic.js";
import {structuralFinding} from "../scanners/structural-finding.js";
import type {TreeStructuralResult} from "../scanners/tree-sitter-structural.js";

type Input = {readonly path: string; readonly source: string};
type Result = TreeStructuralResult & {readonly python?: PythonSemanticResult};
type Row = {status: number; findings: number[]};
const rules = ["nested-or-callback-loop", "sort-in-loop", "repeated-scan", "membership-in-loop"] as const;

function decode(language: string, path: string, {status, findings}: Row): Result {
  if ((status !== 1 && status !== 2) || findings.length % 2 || (status === 2 && findings.length))
    throw new Error("Invalid Blood worker result for " + path);
  const seen = new Set<number>(),
    structural = [],
    semantic = [];
  for (let i = 0; i < findings.length; i += 2) {
    const code = findings[i]!,
      line = findings[i + 1]!;
    const key = line * 8 + code;
    if (seen.has(key)) continue;
    seen.add(key);
    const rule = rules[code - 1];
    if (rule) structural.push(structuralFinding(path, line, rule));
    else if (language === "python" && (code === 5 || code === 6))
      semantic.push(pythonMembershipFinding(path, line, code === 5 ? "linear" : "unknown"));
    else throw new Error("Unknown Blood rule");
  }
  const coverage: ParseCoverage =
    status === 1
      ? {language, status: "complete"}
      : {language, status: "partial", error: "The grammar reported one or more syntax errors."};
  return {coverage, findings: structural, ...(language === "python" ? {python: pythonResult(coverage, semantic)} : {})};
}

type Chunk = {language: string; size: number; indices: number[]; lengths: number[]};

async function run(chunk: Chunk, files: readonly Input[], signal: AbortSignal): Promise<Result[]> {
  signal.throwIfAborted();
  const {language, size, indices, lengths} = chunk;
  const module = await loadBloodModule(language);
  signal.throwIfAborted();
  // A dedicated backing store can be transferred without cloning other files
  // from Node's Buffer pool or detaching a caller's snapshot.
  const bytes = Buffer.allocUnsafeSlow(size);
  let offset = 0;
  for (const i of indices) offset += bytes.write(files[i]!.source, offset);
  if (offset !== size) throw new Error("Blood input size mismatch");
  const worker = new Worker(new URL("../../engine/portable.mjs", import.meta.url), {
    workerData: {module, language, bytes, lengths},
    transferList: [bytes.buffer],
    execArgv: [],
  });
  let abort: () => void = () => {};
  try {
    const rows = await new Promise<Row[]>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, {once: true});
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("messageerror", reject);
      worker.once("exit", (code) => reject(new Error("Blood worker exited without results (" + code + ")")));
    });
    if (rows.length !== indices.length) throw new Error("Blood worker result count mismatch");
    return rows.map((row, i) => decode(language, files[indices[i]!]!.path, row));
  } finally {
    signal.removeEventListener("abort", abort);
    await worker.terminate();
  }
}

/** Dispatch the captured inputs only. Never look up workers in the scan target. */
export async function scanBloodBatch(
  inputs: readonly Input[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, Result>> {
  signal?.throwIfAborted();
  if (!inputs.length) return new Map();
  // Bind paths to the exact strings measured before awaiting module loads.
  let total = 0;
  const files = inputs.map(({path, source}) => {
    const size = Buffer.byteLength(source);
    total += size;
    return {path, source, size};
  });
  const stop = new AbortController();
  const batchSignal = AbortSignal.any([stop.signal, AbortSignal.timeout(120000), ...(signal ? [signal] : [])]);
  const concurrency = Math.min(2, availableParallelism());
  const limit = 8 * 1024 * 1024;
  // A snapshot fitting in one chunk can leave a second core idle. Divide
  // that budget between workers, keeping larger scans at the full limit
  // to amortize startup. Each file stays intact even if it exceeds the limit.
  const chunkLimit = total <= limit ? limit / concurrency : limit;
  const chunks: Chunk[] = [];
  const active = new Map<string, Chunk>();
  for (const [index, {path, size}] of files.entries()) {
    const language = grammarLanguageForPath(path);
    if (!language) throw new Error("Unsupported Blood grammar for " + path);
    let chunk = active.get(language);
    if (!chunk || chunk.size + size > chunkLimit) {
      chunk = {language, size: 0, indices: [], lengths: []};
      active.set(language, chunk);
      chunks.push(chunk);
    }
    chunk.indices.push(index);
    chunk.lengths.push(size);
    chunk.size += size;
  }
  try {
    const results: Result[] = [];
    const pending = chunks.values();
    async function consume() {
      for (const chunk of pending) {
        const rows = await run(chunk, files, batchSignal);
        rows.forEach((row, i) => {
          results[chunk.indices[i]!] = row;
        });
      }
    }
    await Promise.all(Array.from({length: Math.min(concurrency, chunks.length)}, consume));
    batchSignal.throwIfAborted();
    return new Map(files.map(({path}, i) => [path, results[i]!]));
  } finally {
    stop.abort();
  }
}

export async function scanPythonSemantic(
  path: string,
  source: string,
  signal?: AbortSignal,
): Promise<PythonSemanticResult> {
  if (grammarLanguageForPath(path) !== "python") return referencePython(path, source, signal);
  const result = (await scanBloodBatch([{path, source}], signal)).get(path)?.python;
  if (!result) throw new Error("Missing Python result for " + path);
  return result;
}
