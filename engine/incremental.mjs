import {createHash} from "node:crypto";
import {grammarLanguageForPath} from "../dist/parsers/tree-sitter-runtime.js";
import {Pool} from "./engine.mjs";

// A file-local result is independent of what its imports do. The call graph
// consumes the snapshot separately and never invalidates structural trees.
export class Session {
  #cache = new Map();
  #pool = new Pool();
  #busy = false;
  #analysis;
  close() {
    this.#pool.close();
    this.#cache.clear();
    this.#analysis = undefined;
  }
  async update(files, {workers = 4, signal, calls = false} = {}) {
    if (this.#busy) throw new Error("Concurrent session updates are not supported");
    this.#busy = true;
    try {
      signal?.throwIfAborted();
      // Retain the exact input strings used for hashing across asynchronous work.
      const snapshot = calls ? [] : undefined;
      const next = new Map(),
        selected = [];
      for (const {path, source} of files) {
        if (next.has(path)) throw new Error("Duplicate path: " + path);
        snapshot?.push({path, source});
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
        const relevant = (path) => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path) || grammarLanguageForPath(path) === "python";
        const changed =
          selected.some((f) => relevant(f.path)) ||
          [...this.#cache.keys()].some((path) => relevant(path) && !next.has(path));
        if (this.#analysis && !changed) analysis = this.#analysis;
        else {
          const {analyzeCalls} = await import("./calls.mjs");
          analysis = analyzeCalls(snapshot, signal, next);
        }
      }
      signal?.throwIfAborted();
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
      this.#busy = false;
    }
  }
}
