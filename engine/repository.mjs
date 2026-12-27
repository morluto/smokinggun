import {scanRepository} from "../dist/scan/repository.js";
import {Session} from "./incremental.mjs";

// Batch only the captured snapshot, preserving selection, limits and host diagnostics.
export async function scanNative(root, options, {workers = 4, session, calls = false} = {}) {
  const active = session ?? new Session();
  let details;
  try {
    const result = await scanRepository(root, {
      ...options,
      async structuralBatch(files, signal) {
        const {results, python, hotspots, callCoverage} = await active.update(files, {workers, signal, calls});
        if (calls) details = {hotspots, callCoverage};
        return new Map(files.map(({path}, i) => [path, {...results[i], python: python.get(path)}]));
      },
    });
    if (calls && !details) throw new Error("Call analysis requires a captured structural snapshot");
    return {...result, ...details};
  } finally {
    if (!session) active.close();
  }
}
