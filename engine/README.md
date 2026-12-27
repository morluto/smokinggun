# Blood structural engine

Opt-in prototype for the four structural rules. The installed SmokingGun CLI still defaults to WebAssembly. The Blood worker owns loop context and classifies nesting, sorting, collection transforms, and membership. A C adapter walks Tree-sitter cursors and reads named fields. Node schedules isolated processes, reconstructs findings with the existing protocol code, and maintains the optional incremental session. The same native traversal computes Python membership and optional call facts. The host resolves Python bindings from those facts and uses the TypeScript compiler for JS/TS symbols.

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

The optional graph reports **possible** paths to loops, membership checks, collection transforms and sorts. It neither executes target code nor estimates observed runtime. A chain entry with dispatch includes the receiver evidence and the number of distinct candidate bodies at that edge. A repeated site can produce multiple chains. Counts of resolved sites include speculative edges and do not certify a unique runtime implementation.

- JS and TS use compiler symbols for named imports, function declarations, const functions, methods and function-valued properties. Dot and literal-string accesses use receiver types at the call site. Include explicit subclasses for base-typed instances and deduplicate inherited bodies. A direct constructor expression selects the constructed type. Instance field initializers have their own execution context. Static initializers, computed keys and decorators inherit the declaration context. Reject unknown keys, any, ambiguous declarations, generators, missing implementations and sets above 16 receiver types.
- Python uses byte ranges emitted during the same native traversal as membership analysis. The host converts columns to one-based UTF-16 and resolves unique module functions, simple single-name from-imports (including aliases), and self methods in local single-inheritance hierarchies of up to 16 classes. Only directly awaited coroutine calls link to async bodies. Deferred scheduling and calls through stored coroutine objects are outside the model. Scope binding collection precedes linking, so a parameter or later assignment can hide a definition. Candidates assume ordinary lookup, the snapshot root as import root and no runtime replacement. Decorated bodies, nested closures, comprehensions, multiple inheritance, runtime imports, custom lookup and monkey patches are outside the model. The unresolved count covers visited calls only. Membership cost stays symbolic. An unambiguous local set or dictionary literal or a unique initializer write of such a literal to a self attribute suppresses the lookup candidate. This is a heuristic and can miss later mutations outside the model.
- JS/TS inputs are sorted by path and grouped into compiler programs of up to 8 MiB of UTF-8 source. See jsPartitions and skippedOversize. A cut import loses its edge. Possible overrides in other groups can also be absent. The limit bounds source per program, not peak RSS. Syntax errors and oversized individual files are reported and cause exit 3. Coverage is always partial.
- An unchanged snapshot reuses the graph. A relevant edit or deletion rebuilds the graph in a separate Node worker. The host copies selected JS/TS and Python sources and Python call facts into the worker. Aborting the update or closing the session terminates that worker and discards its pending graph. Local structural and Python results remain reusable. Turning calls on for previously scanned Python files requires collecting their missing call facts once.

### Why propagation terminates

Start with distance zero for each body containing a recognized operation. Visit those bodies in insertion order. When a visited body has an unmarked caller, mark that caller and append it to the queue with a pointer to the visited body. The queue is a Map whose iterator includes appended keys. By induction, each layer has a witness one edge shorter in the preceding layer. Every reachable caller is marked when the first such predecessor is processed. Each body enters once, so cycles terminate and pointers cannot cycle. This costs O(V + E) before rendering. The shortest-path guarantee applies to the extracted graph only. A conditional O(m n) scenario assumes m executions each visiting at most n elements. Early exits, constant-time containers, deferred work and infeasible paths can change the actual cost.

## Correctness argument and limits

- **Traversal.** The native cursor visits named nodes in preorder. Each depth slot is overwritten before the next child uses it. Assuming identical grammar trees and matching fields, induction on depth shows that the Blood repeated flag equals the reference predicate loopDepth > 0. For ordinary children it inherits the parent flag or a repeating loop edge. Setup and exit edges preserve only the outer flag. JavaScript function boundaries reset the flag, except for direct invocations and recognized iteration callbacks. All four rules only need that predicate.
- **Ordering.** Each input index enters exactly one bin. Per-file output preserves traversal order, with duplicates removed by rule and line. The host writes results back at their original indices. A malformed response, missing record, timeout, or worker error rejects the batch. A syntax-error tree produces partial coverage and no findings.
- **Local reuse.** Each structural and Python result depends on the path and text in one build. Changed digests produce one parse each. Deletions leave the result cache. Unchanged importers keep their local results. The old speculative import graph option is superseded by the separate call analysis. Results are committed after success and copied before returning.
- **Tree edits.** Each process retains 16 small-file slots of up to 64 KiB and one independent slot for files above 64 KiB through 1 MiB. Both host and worker thus keep at most 2 MiB each of source bytes per worker, excluding trees, transient buffers and cached results. Larger inputs, evictions and idle shutdowns fall back to full parsing. The host finds a common UTF-8 prefix and suffix and sends the changed middle only. The worker computes old and new byte points, edits the retained tree and parses using that tree. Full and partial trees are both editable. Slots are local to a worker. A failed batch drops the pool. Idle workers expire after 30 seconds. Batches stream through pipes with backpressure.
- **Python.** Blood visits the same tree as the structural detector. Scope overlays isolate branch bindings. Assignment targets are committed after evaluating the right-hand side. As in the reference detector, the inferred collection type is a local heuristic, not runtime type evidence.
- **Scope.** The comparison does not prove parser equivalence on all possible text. The adapter assumes UTF-8 input and ASCII rule names. The worker accepts up to 64 MiB per file, with a 120-second timeout and 64 MiB output cap per process. The normal repository snapshot has separate, tighter input bounds. Benchmark discovery is intended for trusted checkouts only.

## Reproduce the comparisons

With the build above, the default oracle is the TypeScript structural backend in dist. The latest comparison uses main at 4890de4. Earlier comparisons used a separate build of the unchanged parent revision 7e008828ec3abc88b5f53ebedeb18689a3b76554. For an independent comparison, build that revision in another checkout and set ORACLE and REPOSITORY_ORACLE to the corresponding absolute JavaScript files under its dist directory. Preserve its adjacent grammars and node_modules.

```sh
export ORACLE=/path/to/baseline/dist/scanners/tree-sitter-structural.js
export PYTHON_ORACLE=/path/to/baseline/dist/scanners/python-semantic.js
export REPOSITORY_ORACLE=/path/to/baseline/dist/scan/repository.js
node --test --test-concurrency=1 test.mjs edits.test.mjs frontier.test.mjs
node --max-old-space-size=6144 benchmark.mjs /path/to/repo 3
node check-reports.mjs /path/to/repo
node benchmark-calls.mjs /path/to/eslint /path/to/django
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

- [Python binding and name resolution](https://docs.python.org/3/reference/executionmodel.html)
- [Python descriptor precedence](https://docs.python.org/3/howto/descriptor.html)
- [TypeScript narrowing](https://www.typescriptlang.org/docs/handbook/2/narrowing.html)
- [CodeQL JS call graph](https://codeql.github.com/codeql-standard-libraries/javascript/semmle/javascript/CallGraph.qll/module.CallGraph.html)
