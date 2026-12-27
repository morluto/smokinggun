import {createHash} from "node:crypto";
import {posix} from "node:path";
import ts from "typescript";
import {scan} from "./engine.mjs";

// Candidate paths include unresolved imports, so adding a missing module invalidates importers.
function dependencies({path, source}) {
  const candidates = new Set();
  const dir = posix.dirname(path);
  if (/\.[cm]?[jt]sx?$/i.test(path)) {
    for (const {fileName} of ts.preProcessFile(source, true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const base = posix.join(dir, fileName);
      candidates.add(base);
      const stem = base.replace(/\.[cm]?jsx?$/, "");
      for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]) {
        candidates.add(stem + ext);
        candidates.add(stem + "/index" + ext);
      }
    }
  } else if (path.endsWith(".py")) {
    // Best effort for static dotted Python imports. Callers can supply an authoritative graph.
    for (const [, from, names] of source.matchAll(/^[ \t]*(?:from[ \t]+([.\w]+)[ \t]+)?import[ \t]+([^#;\n]+)/gm)) {
      const dots = from?.match(/^\.+/)?.[0].length ?? 0;
      const prefix = dots ? posix.join(dir, "../".repeat(dots - 1)) : "";
      const base = from ? from.slice(dots).replaceAll(".", "/") : "";
      function add(name) {
        const mod = posix.join(prefix, name);
        candidates.add(mod + ".py");
        candidates.add(posix.join(mod, "__init__.py"));
      }
      if (from) add(base);
      for (const name of names.split(",")) {
        const target = name.trim().match(/^[\w.]+/)?.[0];
        if (target) add(posix.join(base, target.replaceAll(".", "/")));
      }
    }
  }
  return candidates;
}

// One session per workspace and worker build. No writes in the scanned repository.
export class Session {
  #cache = new Map();
  #busy = false;
  async update(files, {workers = 4, signal, graph} = {}) {
    if (this.#busy) throw new Error("Concurrent session updates are not supported");
    this.#busy = true;
    try {
      const filesByPath = new Set(files.map((f) => f.path));
      const next = new Map(),
        dirty = new Set(),
        reverse = new Map();
      for (const file of files) {
        const {path, source} = file;
        if (next.has(path)) throw new Error("Duplicate path: " + path);
        const digest = createHash("sha256").update(source, "utf16le").digest("hex");
        const old = this.#cache.get(path);
        const changed = old?.digest !== digest;
        const imports = graph
          ? new Set(graph.get(path) ?? [])
          : changed || old.external
            ? dependencies(file)
            : old.imports;
        if (
          changed ||
          old.external !== Boolean(graph) ||
          imports.size !== old.imports.size ||
          [...imports].some((p) => !old.imports.has(p))
        )
          dirty.add(path);
        next.set(path, {digest, imports, external: Boolean(graph), result: old?.result});
        for (const dep of imports) {
          if (!this.#cache.has(dep) && !filesByPath.has(dep)) continue;
          if (!reverse.has(dep)) reverse.set(dep, []);
          reverse.get(dep).push(path);
        }
      }
      for (const path of this.#cache.keys()) if (!next.has(path)) dirty.add(path);
      // Set iteration visits newly added paths once, including across cycles.
      for (const path of dirty) for (const parent of reverse.get(path) ?? []) dirty.add(parent);
      const selected = files.filter((f) => dirty.has(f.path));
      const fresh = await scan(selected, workers, signal);
      signal?.throwIfAborted();
      selected.forEach(({path}, i) => (next.get(path).result = fresh[i]));
      this.#cache = next;
      return {
        results: files.map((f) => structuredClone(next.get(f.path).result)),
        rescanned: selected.map((f) => f.path),
      };
    } finally {
      this.#busy = false;
    }
  }
}
