import {spawn} from "node:child_process";
import {readdir, readFile} from "node:fs/promises";
import {join, posix} from "node:path";
import {fileURLToPath} from "node:url";
import {grammarLanguageForPath} from "../dist/parsers/tree-sitter-runtime.js";
import {structuralFinding} from "../dist/scanners/structural-finding.js";
import {once} from "node:events";
import {pythonMembershipFinding, pythonResult} from "../dist/scanners/python-semantic.js";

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

// Slices must start and end at UTF-8 boundaries, even for emoji with a common lead byte.
function patch(previous, bytes) {
  let start = 0,
    end = previous.length,
    stop = bytes.length;
  while (start < end && start < stop && previous[start] === bytes[start]) start++;
  while ((bytes[start] & 192) === 128) start--;
  while (end > start && stop > start && previous[end - 1] === bytes[stop - 1]) {
    end--;
    stop--;
  }
  while ((bytes[stop] & 192) === 128) {
    stop++;
    end++;
  }
  return {start, end, payload: bytes.subarray(start, stop)};
}

class Worker {
  slots = new Map();
  large = new Map();
  child = spawn(worker, [], {stdio: ["pipe", "pipe", "inherit"]});
  constructor() {
    this.child.on("error", (error) => this.child.stdout.destroy(error));
    this.child.stdin.on("error", (error) => this.child.stdout.destroy(error));
    this.child.stdout.on("error", () => this.close());
  }
  close() {
    this.child.stdin.end();
    this.child.kill();
    this.slots.clear();
    this.large.clear();
  }
  frame({path, source, collect}, stats, keep) {
    const lang = grammarLanguageForPath(path);
    if (!lang) throw new Error("Unsupported grammar for " + path);
    const size = Buffer.byteLength(source);
    if (size > 64 * 1024 * 1024) throw new Error("Worker input too large: " + path);
    let slot = 0,
      start = 0,
      end = 0xffffffff,
      payload = source;
    // Reserve a separate slot so a large working file survives small-file churn.
    const large = size > 65536;
    const slots = large ? this.large : this.slots;
    const prior = slots.get(path);
    if (keep && size <= 1024 * 1024) {
      const bytes = Buffer.from(source);
      if (prior) {
        slot = prior.slot;
        ({start, end, payload} = patch(prior.bytes, bytes));
        slots.delete(path);
      } else if (slots.size === (large ? 1 : 16)) {
        const [victim, old] = slots.entries().next().value;
        slot = old.slot;
        slots.delete(victim);
      } else slot = large ? 17 : slots.size + 1;
      slots.set(path, {slot, bytes});
    }
    const length = typeof payload === "string" ? size : payload.length;
    stats.payloadBytes += length;
    const header = [lang === "csharp" ? "c_sharp" : lang, slot, start, end, length, collect ? 1 : 0].join(" ") + "\n";
    return {header, payload};
  }
  async send(files, stats, keep) {
    const input = this.child.stdin;
    for (const file of files) {
      const {header, payload} = this.frame(file, stats, keep);
      input.cork();
      input.write(header);
      const ready = input.write(payload);
      input.uncork();
      if (!ready) await once(input, "drain");
    }
  }
  async receive(files, stats) {
    const results = [];
    let rest = "",
      facts = [],
      found = new Map(),
      semantic = new Map(),
      size = 0;
    for await (const chunk of this.child.stdout.iterator({destroyOnReturn: false})) {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) throw new Error("Worker output too large");
      const lines = (rest + chunk.toString("ascii")).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        const file = files[results.length];
        if (!file) throw new Error("Extra worker output");
        const status = /^=([12]) ([01])$/.exec(line);
        if (status) {
          const language = grammarLanguageForPath(file.path);
          if (status[1] === "2" && (found.size || semantic.size)) throw new Error("Partial tree returned findings");
          const coverage =
            status[1] === "1"
              ? {language, status: "complete"}
              : {language, status: "partial", error: "The grammar reported one or more syntax errors."};
          stats.parses++;
          stats.incremental += Number(status[2]);
          results.push({
            facts: file.collect ? facts : undefined,
            structural: {coverage, findings: [...found.values()]},
            python: language === "python" ? pythonResult(coverage, [...semantic.values()]) : undefined,
          });
          facts = [];
          found = new Map();
          semantic = new Map();
        } else {
          if (file.collect && line.startsWith("@")) {
            facts.push(line.slice(1));
            continue;
          }
          const match = /^([1-6]) ([1-9]\d*)$/.exec(line);
          if (!match) throw new Error("Invalid worker response");
          const rule = Number(match[1]),
            row = Number(match[2]);
          if (rule > 4) {
            if (!semantic.has(line))
              semantic.set(line, pythonMembershipFinding(file.path, row, rule === 5 ? "linear" : "unknown"));
          } else if (!found.has(line)) found.set(line, structuralFinding(file.path, row, rules[rule]));
        }
      }
      if (results.length === files.length && !rest) return results;
    }
    throw new Error("Incomplete worker output");
  }
  async run(files, stats, signal, keep) {
    const child = this.child;
    stats.pids.push(child.pid);
    child.ref();
    child.stdout.ref();
    child.stdin.ref();
    const timeout = AbortSignal.timeout(120000);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const abort = () => this.close();
    stop.addEventListener("abort", abort, {once: true});
    try {
      stop.throwIfAborted();
      const [, results] = await Promise.all([this.send(files, stats, keep), this.receive(files, stats)]);
      return results;
    } finally {
      child.unref();
      child.stdout.unref();
      child.stdin.unref();
      stop.removeEventListener("abort", abort);
      stop.throwIfAborted();
    }
  }
}

export class Pool {
  #workers = [];
  #timer;
  close() {
    clearTimeout(this.#timer);
    for (const worker of this.#workers) worker?.close();
    this.#workers = [];
  }
  async run(files, workers = 4, signal, keep = true) {
    if (!Number.isInteger(workers) || workers < 1 || workers > 32) throw new RangeError("Expected 1–32 workers");
    signal?.throwIfAborted();
    clearTimeout(this.#timer);
    while (this.#workers.length > workers) this.#workers.pop()?.close();
    const stats = {parses: 0, incremental: 0, payloadBytes: 0, pids: []};
    const bins = Array.from({length: workers}, () => ({size: 0, indices: []}));
    const output = Array.from({length: files.length});
    for (const index of [...files.keys()].sort((a, b) => files[b].source.length - files[a].source.length)) {
      const owner = this.#workers.findIndex((w) => w?.slots.has(files[index].path) || w?.large.has(files[index].path));
      const bin = owner < 0 ? bins.reduce((a, b) => (a.size <= b.size ? a : b)) : bins[owner];
      bin.indices.push(index);
      bin.size += files[index].source.length + 1;
    }
    try {
      await Promise.all(
        bins.map(async ({indices}, i) => {
          if (!indices.length) return;
          const w = (this.#workers[i] ??= new Worker());
          const rows = await w.run(
            indices.map((index) => files[index]),
            stats,
            signal,
            keep,
          );
          indices.forEach((index, j) => (output[index] = rows[j]));
        }),
      );
      return {output, stats};
    } catch (error) {
      this.close();
      throw error;
    } finally {
      if (keep && this.#workers.length) {
        this.#timer = setTimeout(() => this.close(), 30000);
        this.#timer.unref();
      }
    }
  }
}
export async function scan(files, workers = 4, signal) {
  const pool = new Pool();
  try {
    return (await pool.run(files, workers, signal, false)).output.map((r) => r.structural);
  } finally {
    pool.close();
  }
}
