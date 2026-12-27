# Blood structural engine

Opt-in prototype for the four structural rules. The installed SmokingGun CLI still defaults to WebAssembly. The Blood worker owns loop context and classifies nesting, sorting, collection transforms, and membership. A C adapter walks Tree-sitter cursors and reads named fields. Node schedules isolated processes, reconstructs findings with the existing protocol code, and maintains the optional incremental session. Python and TypeScript semantic analysis stay in the existing host.

## Build and run

Tested on Linux x86-64 with Blood 0.0.24, Clang 19, GNU ar, Python 3.12, Git, Node 24 and pnpm 11. Use a trusted checkout. Building fetches and compiles third-party C code. Scanning itself is offline.

```sh
# From the SmokingGun root
pnpm install --frozen-lockfile
pnpm build
cd engine
python3 build.py
blood lint
node --test --test-concurrency=1 test.mjs edits.test.mjs
node scan.mjs /path/to/repository 4
```

Set BLOOD_CC to an absolute Clang path if needed. The build script checks out the revisions in the parent grammar.lock.json and a fixed Tree-sitter runtime revision in engine/build. All native outputs stay there. Keep a separate build directory per checkout. Rebuild after upgrading the toolchain or grammar lock.

The example prints one standard ScanReportV2 document for the structural runtime profile and exits 3 on incomplete coverage. Worker errors fail the scan. No automatic fallback or target-repository executable is used. For other profiles, import scanNative from repository.mjs and pass the same options as scanRepository. Pass a Session from incremental.mjs in the third argument to reuse results across updates to one workspace. Start a fresh session when the engine or grammar build changes.

## Correctness argument and limits

- **Traversal.** The native cursor visits named nodes in preorder. Each depth slot is overwritten before the next child uses it. Assuming identical grammar trees and matching fields, induction on depth shows that the Blood repeated flag equals the reference predicate loopDepth > 0. For ordinary children it inherits the parent flag or a repeating loop edge. Setup and exit edges preserve only the outer flag. JavaScript function boundaries reset the flag, except for direct invocations and recognized iteration callbacks. All four rules only need that predicate.
- **Ordering.** Each input index enters exactly one bin. Per-file output preserves traversal order, with duplicates removed by rule and line. The host writes results back at their original indices. A malformed response, missing record, timeout, or worker error rejects the batch. A syntax-error tree produces partial coverage and no findings.
- **Reuse.** For a fixed build, each structural result depends only on the exact path and text. The session keys by path and hashes UTF-16 source units. It invalidates changed inputs, changed edges, removed paths, and every reachable reverse dependent. Cycles terminate because each path enters the dirty set once. The cache is replaced only after successful scanning. The caller receives copies. A clean structural rescan must agree assuming no digest collisions and deterministic parsing.
- **Graph limits.** JS and TS use TypeScript preprocessing and relative path candidates. Python uses a best-effort dotted import matcher. Dynamic imports, aliases, multiline imports and package resolution can be missed. Other languages use file-local invalidation. Supply a complete Map from paths to iterable dependency paths as graph for authoritative edges. Missing edges do not affect today's file-local structural rules. Do not reuse this graph as a sound cross-file type analysis.
- **Scope.** This is file-level incremental analysis. Each invalidated file is reparsed. There is no persistent daemon or subtree edit cache. The comparison does not prove parser equivalence on all possible text. The adapter assumes UTF-8 input and ASCII rule names. The worker accepts up to 64 MiB per file, with a 120-second timeout and 64 MiB output cap per process. The normal repository snapshot has separate, tighter input bounds. Benchmark discovery is intended for trusted checkouts only.

## Reproduce the comparisons

With the build above, the default oracle is the TypeScript structural backend in dist. The recorded comparisons used a separate build of the unchanged parent revision 7e008828ec3abc88b5f53ebedeb18689a3b76554. For an independent comparison, build that revision in another checkout and set ORACLE and REPOSITORY_ORACLE to the corresponding absolute JavaScript files under its dist directory. Preserve its adjacent grammars and node_modules.

```sh
export ORACLE=/path/to/baseline/dist/scanners/tree-sitter-structural.js
export REPOSITORY_ORACLE=/path/to/baseline/dist/scan/repository.js
node --test --test-concurrency=1 test.mjs edits.test.mjs
node --max-old-space-size=6144 benchmark.mjs /path/to/repo 3
node check-reports.mjs /path/to/repo
python3 footprint.py /path/to/repo
```

Run benchmark.mjs once per checkout. See results for Git revisions, snapshot hashes, per-trial timings, edits and comparison counts. The script captures all supported regular files outside .git and node_modules once. It alternates execution order and includes worker startup, transfer and reconstruction. Discovery is timed separately. It compares every ordered finding and coverage record, then compares an in-memory edit against both the reference and a clean native run. The edited file is the first complete JS, TS or Python file over 1,024 source units. No target files are changed.

check-reports.mjs exercises the actual repository pipeline, with its default exclusions, source limits, runtime profile, representative findings and policy findings. It compares every field except timings. footprint.py independently samples combined resident memory of the Node host and its direct workers on Linux every 10 ms. Shared pages can count multiple times, and short peaks can be missed.

## Design references

- [Blood C ABI and host services](https://github.com/anomalyco/blood/blob/v0.0.24/docs/guide/ffi.md)
- [Tree-sitter cursor traversal](https://tree-sitter.github.io/tree-sitter/using-parsers/4-walking-trees.html)
- [Tree ownership and edits](https://tree-sitter.github.io/tree-sitter/using-parsers/3-advanced-parsing.html)
