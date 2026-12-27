# Blood structural engine

Opt-in prototype for the four structural rules. The installed SmokingGun CLI still defaults to WebAssembly. The Blood worker owns loop context and classifies nesting, sorting, collection transforms, and membership. A C adapter walks Tree-sitter cursors and reads named fields. Node schedules isolated processes, reconstructs findings with the existing protocol code, and maintains the optional incremental session. The same native traversal computes Python membership facts. TypeScript semantics and optional cross-function analysis use the compiler in the host.

## Build and run

Tested on Linux x86-64 with Blood 0.0.24, Clang 19, GNU ar, Python 3.12, Git, Node 24 and pnpm 11. Use a trusted checkout. Building fetches and compiles third-party C code. Scanning itself is offline.

```sh
# From the SmokingGun root
pnpm install --frozen-lockfile
pnpm build
cd engine
python3 build.py
blood lint
node --test --test-concurrency=1 test.mjs edits.test.mjs frontier.test.mjs
node scan.mjs /path/to/repository 4
node scan.mjs /path/to/repository 4 --python --calls
```

Set BLOOD_CC to an absolute Clang path if needed. The build script checks out the revisions in the parent grammar.lock.json and a fixed Tree-sitter runtime revision in engine/build. All native outputs stay there. Keep a separate build directory per checkout. Rebuild after upgrading the toolchain or grammar lock.

The first example prints one ScanReportV2 for the structural runtime profile. Add --python to include Python semantic results. Add --calls for a single JSON envelope containing report, hotspots, and callCoverage. Incomplete parser coverage or skipped syntax exits 3. Worker errors fail the scan. No automatic fallback or target-repository executable is used. For other profiles, import scanNative from repository.mjs with the same options as scanRepository.

## Repeated scans

Pass the same Session to scanNative within one process. Each CLI invocation starts a new host. A session owns worker processes, retained native syntax trees, and a cache of local results. Call close when done.

```js
import {Session} from "./incremental.mjs";
import {scanNative} from "./repository.mjs";

const session = new Session();
try {
  for await (const root of changes) {
    const result = await scanNative(root, options, {session, workers: 4, calls: true});
    consume(result);
  }
} finally {
  session.close();
}
```

For immutable in-memory snapshots, use session.update(files, {workers: 4, calls: true}) with an array of path and source pairs. Results include structural results in input order, a Python result map, rescanned paths, and stats. Payload counts exclude framing. Use one session per workspace and build. Updates are serialized by the caller. A session rejects overlapping updates.

## Interprocedural candidates

For JS and TS, the snapshot-only compiler resolves direct calls to function declarations and const functions, including named imports. The detector seeds each function containing a loop, search, transform or sort with a witness. A backward breadth-first traversal attaches one shortest witness to each caller. Each function enters the queue once, so cycles terminate. A repeated call site with a reachable witness gets a chain with source coordinates. The graph pass is linear in vertices and edges before rendering chains. Type checking and output have separate costs.

The cost model is conditional on the number of executions and elements processed. Early exits, custom methods, dispatch, callbacks passed by name and recursion can change actual costs. Unresolved calls and skipped files are counted. Coverage is explicitly partial. No library declarations or target configuration are loaded. The graph is rebuilt for JS/TS snapshot changes and reused for unchanged inputs. This option can be expensive on large workspaces. It does not infer Python call chains.

## Correctness argument and limits

- **Traversal.** The native cursor visits named nodes in preorder. Each depth slot is overwritten before the next child uses it. Assuming identical grammar trees and matching fields, induction on depth shows that the Blood repeated flag equals the reference predicate loopDepth > 0. For ordinary children it inherits the parent flag or a repeating loop edge. Setup and exit edges preserve only the outer flag. JavaScript function boundaries reset the flag, except for direct invocations and recognized iteration callbacks. All four rules only need that predicate.
- **Ordering.** Each input index enters exactly one bin. Per-file output preserves traversal order, with duplicates removed by rule and line. The host writes results back at their original indices. A malformed response, missing record, timeout, or worker error rejects the batch. A syntax-error tree produces partial coverage and no findings.
- **Local reuse.** Each structural and Python result depends on the path and text in one build. Changed digests produce one parse each. Deletions leave the result cache. Unchanged importers keep their local results. The old speculative import graph option is superseded by the separate call analysis. Results are committed after success and copied before returning.
- **Tree edits.** Each process retains up to 16 trees for sources up to 64 KiB each. Larger inputs, evictions and idle shutdowns fall back to full parsing. The host finds a common UTF-8 prefix and suffix and sends the changed middle only. The worker computes old and new byte points, edits the retained tree and parses using that tree. Full and partial trees are both editable. Slots are local to a worker. A failed batch drops the pool. Idle workers expire after 30 seconds. Batches stream through pipes with backpressure.
- **Python.** Blood visits the same tree as the structural detector. Scope overlays isolate branch bindings. Assignment targets are committed after evaluating the right-hand side. As in the reference detector, the inferred collection type is a local heuristic, not runtime type evidence.
- **Scope.** The comparison does not prove parser equivalence on all possible text. The adapter assumes UTF-8 input and ASCII rule names. The worker accepts up to 64 MiB per file, with a 120-second timeout and 64 MiB output cap per process. The normal repository snapshot has separate, tighter input bounds. Benchmark discovery is intended for trusted checkouts only.

## Reproduce the comparisons

With the build above, the default oracle is the TypeScript structural backend in dist. The recorded comparisons used a separate build of the unchanged parent revision 7e008828ec3abc88b5f53ebedeb18689a3b76554. For an independent comparison, build that revision in another checkout and set ORACLE and REPOSITORY_ORACLE to the corresponding absolute JavaScript files under its dist directory. Preserve its adjacent grammars and node_modules.

```sh
export ORACLE=/path/to/baseline/dist/scanners/tree-sitter-structural.js
export PYTHON_ORACLE=/path/to/baseline/dist/scanners/python-semantic.js
export REPOSITORY_ORACLE=/path/to/baseline/dist/scan/repository.js
node --test --test-concurrency=1 test.mjs edits.test.mjs frontier.test.mjs
node --max-old-space-size=6144 benchmark.mjs /path/to/repo 3
node check-reports.mjs /path/to/repo
python3 footprint.py /path/to/repo
node --max-old-space-size=6144 verify-corpus.mjs /path/to/eslint /path/to/vscode
# Build the old engine in its own checkout at 53054484 before this command.
BASELINE_SESSION=/path/to/old/engine/incremental.mjs node verify-session.mjs /path/to/django
```

Run benchmark.mjs once per checkout. See results for Git revisions, snapshot hashes, per-trial timings, edits and comparison counts. The script captures all supported regular files outside .git and node_modules once. It alternates execution order and includes worker startup, transfer and reconstruction. Discovery is timed separately. It compares every ordered finding and coverage record, then compares an in-memory edit against both the reference and a clean native run. The edited file is the first complete JS, TS or Python file over 1,024 source units. No target files are changed.

check-reports.mjs exercises the actual repository pipeline, with its default exclusions, source limits, runtime profile, representative findings and policy findings. It compares every field except timings. footprint.py independently samples combined resident memory of the Node host and its direct workers on Linux every 10 ms. Shared pages can count multiple times, and short peaks can be missed.

## Design references

- [Blood C ABI and host services](https://github.com/anomalyco/blood/blob/v0.0.24/docs/guide/ffi.md)
- [Tree-sitter cursor traversal](https://tree-sitter.github.io/tree-sitter/using-parsers/4-walking-trees.html)
- [Tree ownership and edits](https://tree-sitter.github.io/tree-sitter/using-parsers/3-advanced-parsing.html)
