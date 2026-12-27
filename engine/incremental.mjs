import {Worker} from "node:worker_threads";
import {createHash} from "node:crypto";
import {grammarLanguageForPath} from "../dist/parsers/tree-sitter-runtime.js";
import {Pool} from "./engine.mjs";

// The compiler and graph traversal are synchronous. Keep them off the host
// event loop so a timer or a session close can interrupt either phase.
async function callGraph(snapshot, cache, signal) {
  signal.throwIfAborted();
  for (const file of snapshot) {
    const {facts, structural} = cache.get(file.path).row;
    if (facts) {
      file.facts = facts;
      file.complete = structural.coverage.status === "complete";
    }
  }
  const worker = new Worker(new URL("./call-worker.mjs", import.meta.url), {
    workerData: snapshot,
    execArgv: [],
  });
  let abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, {once: true});
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error("Call worker exited without a result (" + code + ")")));
    });
  } finally {
    signal.removeEventListener("abort", abort);
    await worker.terminate();
  }
}

function relevant(path) {
  return /\.(?:[cm]?js|jsx|ts|tsx|py)$/i.test(path);
}

// A file-local result is independent of what its imports do. The call graph
// consumes the snapshot separately and never invalidates structural trees.
export class Session {
  #cache = new Map();
  #pool = new Pool();
  #active;
  #analysis;
  close() {
    this.#active?.abort();
    this.#pool.close();
    this.#cache.clear();
    this.#analysis = undefined;
  }
  async update(files, {workers = 4, signal, calls = false} = {}) {
    if (this.#active) throw new Error("Concurrent session updates are not supported");
    this.#active = new AbortController();
    try {
      signal = signal ? AbortSignal.any([signal, this.#active.signal]) : this.#active.signal;
      signal.throwIfAborted();
      // Retain the exact input strings used for hashing across asynchronous work.
      const snapshot = calls ? [] : undefined;
      const next = new Map(),
        selected = [];
      for (const {path, source} of files) {
        if (next.has(path)) throw new Error("Duplicate path: " + path);
        if (snapshot && relevant(path)) snapshot.push({path, source});
        const digest = createHash("sha256").update(source, "utf16le").digest("hex");
        const old = this.#cache.get(path);
        const collect = calls && grammarLanguageForPath(path) === "python";
        if (old?.digest === digest && (!collect || old.row.facts)) next.set(path, old);
        else {
          next.set(path, {digest});
          selected.push({path, source, collect});
        }
      }
      const {output, stats} = await this.#pool.run(selected, workers, signal);
      selected.forEach(({path}, i) => (next.get(path).row = output[i]));
      let analysis;
      if (calls) {
        const changed =
          selected.some((f) => relevant(f.path)) ||
          [...this.#cache.keys()].some((path) => relevant(path) && !next.has(path));
        if (this.#analysis && !changed) analysis = this.#analysis;
        else {
          analysis = await callGraph(snapshot, next, signal);
        }
      }
      signal.throwIfAborted();
      const results = [],
        python = new Map();
      for (const [path, {row}] of next) {
        const entry = structuredClone({structural: row.structural, python: row.python});
        results.push(entry.structural);
        if (entry.python) python.set(path, entry.python);
      }
      this.#cache = next;
      this.#analysis = analysis;
      return {results, python, stats, rescanned: selected.map((f) => f.path), ...structuredClone(analysis)};
    } finally {
      this.#active = undefined;
    }
  }
}
