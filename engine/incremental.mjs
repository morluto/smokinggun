import {CallWorker} from "./call-client.mjs";
import {createHash} from "node:crypto";
import {grammarLanguageForPath, isTypeScriptPath} from "../dist/source-languages.js";
import {combineCalls, partitionCalls} from "./call-groups.mjs";
import {Pool} from "./engine.mjs";

async function updateCalls(snapshot, cache, previous, unchanged, worker, stats, signal) {
  stats.graphFiles = 0;
  stats.graphBytes = 0;
  stats.graphTransfers = 0;
  // Graph ordering depends on sorted paths, never on the input array order.
  if (unchanged && previous) return previous;
  const {groups, skippedOversize} = partitionCalls(snapshot, cache);
  const next = new Map(),
    pending = [];
  for (const group of groups) {
    const {files, python} = group;
    const key = files[0].path;
    // Cache entries are unique per path and replaced on text or fact changes.
    // The host only retains those entries and the rendered group result.
    const entries = files.map((f) => cache.get(f.path));
    const old = previous?.groups.get(key);
    if (old && old.entries.length === entries.length && entries.every((entry, i) => entry === old.entries[i])) {
      next.set(key, old);
      continue;
    }
    next.set(key, {entries, python});
    pending.push(group);
    stats.graphFiles += files.length;
  }
  if (pending.length) {
    const results = await worker.run(pending, cache, stats, signal);
    pending.forEach(({files}, i) => (next.get(files[0].path).result = results[i]));
  }
  return {groups: next, output: combineCalls(next.values(), skippedOversize)};
}

// A file-local result is independent of what its imports do. The call graph
// consumes the snapshot separately and never invalidates structural trees.
export class Session {
  #cache = new Map();
  #inputs = new WeakMap();
  #pool = new Pool();
  #calls = new CallWorker();
  #active;
  #analysis;
  close() {
    this.#active?.abort();
    this.#pool.close();
    this.#calls.close();
    this.#inputs = new WeakMap();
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
      const inputs = new WeakMap();
      for (const file of files) {
        const {path, source} = file;
        if (next.has(path)) throw new Error("Duplicate path: " + path);
        const collect = calls && grammarLanguageForPath(path) === "python";
        if (snapshot && (collect || isTypeScriptPath(path))) snapshot.push({path, source});
        // The caller may reuse a record and replace its text. Only reuse a
        // digest for an identical immutable string, never for a mutable buffer.
        const previous = this.#inputs.get(file);
        const digest =
          previous && previous.source === source
            ? previous.digest
            : createHash("sha256").update(source, "utf16le").digest("hex");
        if (typeof source === "string") inputs.set(file, {source, digest});
        const old = this.#cache.get(path);
        if (old?.digest === digest && (!collect || old.row.facts)) next.set(path, old);
        else {
          next.set(path, {digest});
          selected.push({path, source, collect});
        }
      }
      const {output, stats} = await this.#pool.run(selected, workers, signal);
      selected.forEach(({path}, i) => (next.get(path).row = output[i]));
      const analysis = calls
        ? await updateCalls(
            snapshot,
            next,
            this.#analysis,
            selected.length === 0 && next.size === this.#cache.size,
            this.#calls,
            stats,
            signal,
          )
        : undefined;
      signal.throwIfAborted();
      const results = [],
        python = new Map();
      for (const [path, {row}] of next) {
        const entry = structuredClone({structural: row.structural, python: row.python});
        results.push(entry.structural);
        if (entry.python) python.set(path, entry.python);
      }
      this.#inputs = inputs;
      this.#cache = next;
      this.#analysis = analysis;
      if (!this.#analysis?.groups.size) this.#calls.close();
      return {results, python, stats, rescanned: selected.map((f) => f.path), ...structuredClone(analysis?.output)};
    } finally {
      this.#active = undefined;
    }
  }
}
