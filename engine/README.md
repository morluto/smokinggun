# Blood structural engine

The installed CLI and repository API run the four structural rules and Python membership analysis in Blood compiled to WebAssembly. The separate native build provides persistent incremental sessions and opt-in call-chain analysis. The Blood worker owns loop context and classifies nesting, sorting, collection transforms, and membership. A C adapter walks Tree-sitter cursors and reads named fields. Node schedules isolated workers and reconstructs findings with the existing protocol code. The same native traversal computes Python membership and optional call facts. The host resolves Python bindings from those facts and uses the TypeScript compiler for JS/TS symbols.

## Packaged worker

The portable and native builds share main.blood, python.blood and tree.c. The portable worker imports only captured input and result callbacks. Unexpected WASI operations throw. The host loads only the grammars in the snapshot. It verifies each compressed module's digest before compiling it once per process. Each thread gets a separate instance. Up to two threads consume single-language chunks of at most 8 MiB of UTF-8 source. When the whole snapshot fits in 8 MiB and two threads are available, the target chunk size is 4 MiB. A file over the chunk limit runs alone. Each chunk uses a dedicated buffer transferred to its worker. The worker copies the indicated slices into WebAssembly memory. No pooled or caller-owned buffer is detached. Results return in input order. Aborts, traps, invalid output or a 120-second batch deadline fail the scan. Partial parses still report incomplete coverage.

Normal builds and installs use the checked-in modules. To regenerate them on Linux, install Blood 0.0.24, tree-sitter-cli 0.26.11, GNU patch, Clang and LLD 19.1.7, libclang-rt-19-dev-wasm32 and wasi-libc (Debian 13, snapshot 574b88d). Set WASI_SYSROOT if the headers and libraries are outside /usr. From engine run the following commands.

```sh
python3 build.py --portable
cd ..
pnpm build
pnpm verify:release
```

The build emits Blood LLVM IR, links one module per pinned parser and compresses each with Node Brotli quality 9. Release checks verify the module set and the binary and normalized build input hashes in blood.lock.json. The build patches a copy of the pinned Swift scanner to allocate one state object, clear it on empty deserialization and use 64-bit token masks. Clang 19 ran out of memory compiling the generated Swift lexer for wasm32. The portable build splits its 2,039 cases into smaller functions, preserving the match flag and advancing once per transition. Recheck these assumptions on grammar upgrades.

The pinned Rust grammar mistakes a primitive name in macro position for a type. The pinned Go grammar permits a type as the first argument of new but misses Go 1.26 value expressions. The build applies the patches under `engine/patches` to fresh copies of the pinned checkouts before generating both parsers. The Go patch keeps make separate. The portable build also emits standalone grammars from those same sources for web-tree-sitter and checks their hashes. On a grammar upgrade, remove patches accepted upstream and rerun both upstream corpus suites with `tree-sitter test` in the generated grammar directories before accepting new hashes.

The Rust patch also recognizes a fenced header at the start of a script, optionally following a shebang. It consumes the header as one token so apparent loops inside metadata contribute no evidence and body lines keep their original numbers. It supports fences of 3 to 255 hyphens, LF or CRLF, and an optional ASCII info string such as `cargo` or `Cargo.toml`. The scanner checks fence syntax only. It does not validate TOML or the selected Rust edition. See the [Rust lexer](https://github.com/rust-lang/rust/blob/main/compiler/rustc_lexer/src/lib.rs) for the upstream rules.

## Native build and run

Tested on Linux x86-64 with Blood 0.0.24, tree-sitter-cli 0.26.11, GNU patch, Clang 19, GNU ar, Python 3.12, Git, Node 24 and pnpm 11. Use a trusted checkout. Building fetches and compiles third-party C code. Scanning itself is offline.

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

For immutable in-memory snapshots, use session.update(files, {workers: 4, calls: true}) with an array of path and source pairs. Results include structural results in input order, a Python result map, rescanned paths, and stats. Payload counts exclude framing. When calls are enabled, stats.graphFiles counts all files in rebuilt groups, stats.graphTransfers counts files sent with source, and stats.graphBytes counts just their UTF-8 source bytes. Paths, Python call facts, worker messages and returned evidence add further costs. Use one session per workspace and build. Updates are serialized by the caller. A session rejects overlapping updates.

## Interprocedural candidates

The optional graph reports **possible** paths to loops, membership checks, collection transforms and sorts. It neither executes target code nor estimates observed runtime. A chain entry with dispatch includes the resolution kind and the number of distinct candidate bodies at that edge. A repeated site can produce multiple chains. Counts of resolved sites include speculative edges and do not certify a unique runtime implementation.

- JS and TS use compiler symbols for named imports, function declarations, const functions, methods and function-valued properties. Dot and literal-string accesses use receiver types at the call site. Include explicit subclasses for base-typed instances and deduplicate inherited bodies. A direct constructor expression selects the constructed type. Instance field initializers have their own execution context. Static initializers, computed keys and decorators inherit the declaration context. Reject unknown keys, any, ambiguous declarations, generators, missing implementations and sets above 16 receiver types.
- For JS/TS iteration methods, a named first argument can introduce a repeated site at the argument itself. An `iteration-callback` entry records the method and the candidate assumes that method invokes its callback repeatedly. This does not add an explicit call to the coverage counts. Snapshot programs omit the standard library, so the method name alone cannot prove array semantics. A declared member in the snapshot prevents this inference, including for inline callbacks, except for global collection interfaces such as Array in declaration files. Under ordinary built-in semantics a lookup on a fresh array literal without spread has a fixed comparison bound. The graph still visits element expressions and arguments. Only direct function bindings and immutable function initializers are followed as named arguments. Bound functions, callback properties and dynamically computed methods remain outside this model.
- Python uses byte ranges emitted during the same native traversal as membership analysis. The host converts columns to one-based UTF-16 and resolves unique module functions, simple single-name from-imports (including aliases), and self methods in local single-inheritance hierarchies of up to 16 classes. Only directly awaited coroutine calls link to async bodies. Deferred scheduling and calls through stored coroutine objects are outside the model. The native stream omits some syntax wrappers. Each scope frame tracks both depth and the full node's end byte, so a deeper fact after that boundary cannot inherit the preceding function, loop or deferred expression. Rebuild the native worker after changing the call fact format. Scope binding collection precedes linking, so a parameter or later assignment can hide a definition. A child method remains unresolved if any known ancestor defines **getattribute** or writes that instance attribute. Candidates assume ordinary lookup, the snapshot root as import root and no runtime replacement. Decorated bodies, nested closures, multiple inheritance, runtime imports, custom lookup and monkey patches are outside the model. The unresolved count covers visited calls only. Membership cost stays symbolic. An unambiguous local set or dictionary literal or a unique initializer write of such a literal to a self attribute suppresses the lookup candidate. This is a heuristic and can miss later mutations outside the model.
- JS/TS inputs are sorted by path and grouped into compiler programs of up to 8 MiB of UTF-8 source. See jsPartitions and skippedOversize. A cut import loses its edge. Possible overrides in other groups can also be absent. The limit bounds source per program, not peak RSS. Syntax errors and oversized individual files are reported and cause exit 3. Coverage is always partial.

### Python evaluation order

The [Python expression reference](https://docs.python.org/3/reference/expressions.html#displays-for-lists-sets-and-dictionaries) puts the first iterable in the enclosing scope. The result expression comes first in [the syntax tree](https://github.com/tree-sitter/tree-sitter-python/blob/master/grammar.js). The worker reads the targets before classifying that result. Filters, result expressions and later iterables can repeat. A generator can repeat them when consumed, so structural results include them. The optional call graph only follows the immediate first iterable of a generator. It follows eager list, set and dictionary comprehensions and treats them as traversals.

Function and lambda defaults inherit their enclosing repetition context. Bodies start at zero depth unless a non-generator lambda is directly invoked. The membership analysis shadows outer collection types at parameter and loop bindings, including tuple targets. Attribute and subscript writes do not bind the receiver. Functions, comprehensions and classes nested in a class body skip its names, as in the [Python resolution rules](https://docs.python.org/3/reference/executionmodel.html#resolution-of-names). Defaults, superclasses and the first iterable still see them. The loop overlay ends at the body boundary. The analysis does not compute a post-loop join, prove a generator is consumed, or model arbitrary calls to closures. See [the membership comparison](results/README.md#python-repeated-membership).

### What an edit invalidates

An unchanged snapshot reuses the entire graph result. Otherwise the session repacks JS/TS programs in path order and recomputes Python groups. Each path has a private entry that changes when its source digest changes or the worker collects missing call facts. A group hit requires the same ordered entries and length. Renames, deletions and shifts in partition boundaries therefore invalidate affected groups. Oversized JS/TS files are excluded before grouping and reported afresh.

Python groups are connected components of possible imports. The session caches each file's top-level function names and supported imports, including unresolved ones. For every imported name that could refer to a function, it joins the importer to both the module and its package initializer when present. Even an empty initializer can make a previously unique call ambiguous. Rechecking these links against the current snapshot catches new exports, component splits and changes in ambiguity.

Every cross-file Python edge the resolver follows must use one of those imports. Shadowing and other exclusions can only remove edges. A witness therefore stays inside a component. The worker reuses file-local bindings but relinks the whole changed component, including cycles. It sees only the current group when resolving calls. A stable sort by Python call path restores file order after combining components and preserves the order within each file. Coverage counts add across groups. Large components still cost a full relink.

The session keeps one call worker for up to 30 seconds of inactivity. It retains a prefix of the current request within 8 MiB of UTF-8 source and uses spare capacity for unchanged entries from other groups. A path alone refers to the exact entry retained by the worker. All other inputs include the source and any Python call facts. The worker resolves the complete group before eviction. It retires after 8 MiB of cumulative JS/TS compilation, when no inputs fit, on cancellation, when calls are disabled or when the session closes. The byte limit covers retained source, excluding bindings and compiler memory. Failed updates never publish group results.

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

With the build above, the default oracle is the TypeScript structural backend in dist. For the portable migration comparison, see [the benchmark notes](results/README.md). The previous native comparison used main at 4890de4. Earlier comparisons used a separate build of the unchanged parent revision 7e008828ec3abc88b5f53ebedeb18689a3b76554. For an independent comparison, build that revision in another checkout and set ORACLE and REPOSITORY_ORACLE to the corresponding absolute JavaScript files under its dist directory. Preserve its adjacent grammars and node_modules.

```sh
export ORACLE=/path/to/baseline/dist/scanners/tree-sitter-structural.js
export PYTHON_ORACLE=/path/to/baseline/dist/scanners/python-semantic.js
export REPOSITORY_ORACLE=/path/to/baseline/dist/scan/repository.js
node --test --test-concurrency=1 test.mjs edits.test.mjs frontier.test.mjs
node --max-old-space-size=6144 benchmark.mjs /path/to/repo 3
node check-reports.mjs /path/to/repo
node benchmark-calls.mjs /path/to/eslint /path/to/django
# Build 43e75a2 in another checkout, including its native worker.
CALL_SESSION=/path/to/43e75a2/engine/incremental.mjs node benchmark-reuse.mjs /path/to/django django/apps/config.py 5 > /tmp/before.json
CALL_EXPECTED=/tmp/before.json node benchmark-reuse.mjs /path/to/django django/apps/config.py 5
python3 footprint.py /path/to/repo
node --max-old-space-size=6144 verify-corpus.mjs /path/to/eslint /path/to/vscode
# Build the old engine in its own checkout at 53054484 before this command.
BASELINE_SESSION=/path/to/old/engine/incremental.mjs node verify-session.mjs /path/to/django
```

Run benchmark.mjs once per checkout. See results for Git revisions, snapshot hashes, per-trial timings, edits and comparison counts. The script captures all supported regular files outside .git and node_modules once. It alternates execution order and includes worker startup, transfer and reconstruction. Discovery is timed separately. It compares every ordered finding and coverage record, then compares an in-memory edit against both the reference and a clean native run. The edited file is the first complete JS, TS or Python file over 1,024 source units. No target files are changed.

benchmark-reuse.mjs first captures the runtime profile and primes structural results. It times the first call graph, an unchanged update, and edits alternating between a repeated scan or sort and a cheap-looking replacement. It verifies the injected chain appears and disappears. CALL_EXPECTED compares the checkout, source digest and ordered output digests against another run. See [session evidence](results/README.md) for the measured paths and limits.

check-reports.mjs exercises the actual repository pipeline, with its default exclusions, source limits, runtime profile, representative findings and policy findings. It compares every field except timings. footprint.py independently samples combined resident memory of the Node host and its direct workers on Linux every 10 ms. Shared pages can count multiple times, and short peaks can be missed.

## Design references

- [Blood C ABI and host services](https://github.com/anomalyco/blood/blob/v0.0.24/docs/guide/ffi.md)
- [Tree-sitter cursor traversal](https://tree-sitter.github.io/tree-sitter/using-parsers/4-walking-trees.html)
- [Tree ownership and edits](https://tree-sitter.github.io/tree-sitter/using-parsers/3-advanced-parsing.html)

- [Python binding and name resolution](https://docs.python.org/3/reference/executionmodel.html)
- [Python descriptor precedence](https://docs.python.org/3/howto/descriptor.html)
- [Node worker messages and structured cloning](https://nodejs.org/api/worker_threads.html#portpostmessagevalue-transferlist)
- [TypeScript program freshness and file resolution](https://github.com/microsoft/TypeScript/blob/main/src/compiler/program.ts)
- [TypeScript narrowing](https://www.typescriptlang.org/docs/handbook/2/narrowing.html)
- [CodeQL JS call graph](https://codeql.github.com/codeql-standard-libraries/javascript/semmle/javascript/CallGraph.qll/module.CallGraph.html)
