import {scanRepository} from "../dist/scan/repository.js";
import {scan} from "./engine.mjs";

// Keep the existing selection, snapshot limits, report, and optional semantic passes.
export function scanNative(root, options, {workers = 4, session, graph} = {}) {
  return scanRepository(root, {
    ...options,
    async structuralBatch(files, signal) {
      const results = session
        ? (await session.update(files, {workers, signal, graph})).results
        : await scan(files, workers, signal);
      return new Map(files.map(({path}, i) => [path, results[i]]));
    },
  });
}
