# Reusing independent Python call graphs

[Samples and digests](python-components.json) compare the [previous session](https://github.com/morluto/smokinggun/commit/d9e05625341507c8dae6b0e39a48ed91f82bc1d4) with component reuse on shared Linux, Node 24.24.0. Both sides used the corrected Python scope resolver and native worker to isolate the effect of reuse. Each pair used the same captured source contents. Three fresh processes per build each ran an initial graph, two unchanged updates and eight edits. The candidate ran second, first, then second. Each edit toggled one synthetic call between sorted and tuple in memory. The target projects were never executed. Values below are medians across 24 edits per row, with the previous build first.

| Edited path | Files relinked | Files sent with source | Update time in ms |
| --- | ---: | ---: | ---: |
| django/apps/config.py | 911 → 1 | 1 → 1 | 37 → 26 |
| django/utils/functional.py | 911 → 280 | 1 → 1 | 35 → 33 |
| pandas/core/frame.py | 390 → 236 | 81 → 33 | 136.5 → 108 |

Each edit parsed one file on both builds. All 99 paired result digests matched, including structural results, Python membership, ordered hotspots and call coverage. The first graph still visits every file. Median initial graph times changed from 1,586 to 1,326 ms, 1,458 to 1,310 ms and 898 to 1,026 ms in table order. Timing varies with load. These samples demonstrate a reduction in relinking work with mixed startup costs. Host peak RSS is cumulative and excludes native child processes.

Use a disposable build of the baseline, with its original grouping and worker client. Copy in the two scope fixes and rebuild its native worker. Check out the target revisions in the sample file and run each pair from the candidate checkout with the matching target root and edited path. Use absolute paths. Repeat with fresh processes in the recorded order. Each array follows the phase order. Timing and peak RSS have one array per run. The remaining fields were identical across the three passes of each build.

```sh
cp engine/tree.c engine/python-calls.mjs "$baseline/engine/"
(cd "$baseline/engine" && python3 build.py)
CALL_SESSION="$baseline/engine/incremental.mjs" node engine/benchmark-reuse.mjs "$root" "$path" 8 2 > "$scratch/baseline.json"
CALL_EXPECTED="$scratch/baseline.json" node engine/benchmark-reuse.mjs "$root" "$path" 8 2
```

## Independent scope controls

The previous resolver could assign a later module statement to the preceding function because the native stream skips wrappers. It still reported chains to a function immediately followed by a same-name assignment to None. With the fix, appending that assignment to the captured module removed seven Django chains through `import_string`, one pandas chain through `new_block_2d` and 16 through `pprint_thing` in separate trials. Removing the assignment restored each original hotspot list. For each function, the incremental session matched a fresh full graph through package ambiguity, malformed source, removal, relocation to an initializer, shadowing and restoration in reversed input order.

# Rust script coverage

For [Cargo at 547f5f3](https://github.com/rust-lang/cargo/tree/547f5f31a464845475af9b51faf3260e3c292762), the standalone capture in `engine/engine.mjs` includes tests and fixtures excluded by the normal scan profile. On all 1,399 captured files, the native session and packaged Blood worker matched the patched web-tree-sitter structural results. All 1,351 previously complete results matched the [prior grammar](https://github.com/morluto/smokinggun/commit/d9e05625341507c8dae6b0e39a48ed91f82bc1d4). The header patch restored complete coverage for 28 more files, with no findings in those 28. The remaining 20 partial results cover 18 negative script fixtures, a Rustfix test with broken syntax and an included expression fragment. The Rust grammar's 151 upstream tests passed.

# Loading only the grammars in the snapshot

[Measurements, revisions and digests](worker-memory.json) compare the [first per-language build](https://github.com/morluto/smokinggun/commit/79308260d6c40b51f32ddebb32f6715624c16e47) against the [combined Blood worker](https://github.com/morluto/smokinggun/commit/891b9583db7386961fe9223c5ae6d2a073e5b7fd). Each row shows the median of three fresh-process scans per build on shared Linux, Node 24.24.0. The new build ran second, first, then second. The runtime profile selected the structural and Python scanners. Times include discovery, snapshot capture, workers and report assembly. They exclude CLI startup, TypeScript semantic analysis and the optional graph. Peak RSS covers the host and its threads.

| Checkout | Discovered | Findings | Combined ms | Per language ms | Combined peak MiB | Per language peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| eslint | 454 | 212 | 1,354 | 1,061 | 295 | 187 |
| django | 933 | 1,223 | 2,439 | 2,361 | 325 | 185 |
| pandas | 422 | 742 | 2,522 | 2,548 | 577 | 414 |
| vite | 1,255 | 272 | 1,998 | 1,131 | 350 | 197 |
| TypeScript | 837 | 1,382 | 8,183 | 7,945 | 822 | 560 |
| swift-syntax | 462 | 140 | 3,755 | 3,871 | 405 | 303 |
| gin | 58 | 26 | 385 | 230 | 210 | 104 |
| rails | 1,608 | 942 | 3,376 | 2,768 | 357 | 240 |
| cargo | 355 | 570 | 2,017 | 1,797 | 308 | 200 |
| vscode | 10,572 | 9,542 | 23,726 | 21,311 | 848 | 611 |

All 30 pairs had identical source digests and serialized results after removing only report.timings. Each pass discovered 16,956 files with 15,051 findings. Peak RSS fell in every pair. Runtime varied with system load and the last pass overlapped some local tests. The new build was slower at the median on pandas and Swift Syntax. The npm archive grew from 3,851,311 to 4,679,759 bytes because each grammar links its own copy of the common runtime. The memory figures reflect the full change, including deferring compiler imports and retaining only decoded source strings.

We repeated the two slower targets in four more pairs with no other local scans or tests running, alternating the order starting with the candidate. All eight digests matched. The pandas median changed from 2,300 to 2,033 ms and Swift Syntax from 3,392 to 3,662 ms. The new build was faster in two of four Swift pairs. The memory reduction repeated in all eight pairs. These small timing samples do not establish a uniform speedup.

Build both revisions in separate trusted checkouts. Run from the candidate checkout with the same target revisions as the measurements. Only the two scanner builds are executed.

```sh
for order in 0 1 0; do
  BLOOD_FIRST=$order node --max-old-space-size=1024 engine/benchmark-portable.mjs /path/to/baseline \
    ../eslint ../django ../pandas ../vite ../TypeScript ../swift-syntax ../gin ../rails ../cargo ../vscode
done
```

## Python repeated membership

[Raw runs, revisions and digests](python-regions.json) compare a5f70d6 with the comprehension changes. Capture regular Python files via the runtime scan profile. Run a new process pinned to two CPUs with a two-worker native session and calls enabled. Measure the first update and the next update of the same snapshot, excluding capture. Input and call witness hashes use SHA-256 over UTF-8 JSON.stringify of the ordered arrays. Peak RSS covers the Node host only.

| Checkout | Python files | Repeated comparison lines before → after | Call witnesses before → after | Cold median ms | Unchanged median ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Django | 911 | 458 → 545 | 103 → 144 | 1,452 → 1,306 | 20 → 45 |
| pandas | 390 | 292 → 414 | 140 → 175 | 1,591 → 1,725 | 24 → 24 |

Each median uses three observations. The increase in output costs time and timing varies under load. All unchanged updates parsed zero files and returned identical findings and witnesses to their own cold runs. The new graph retained every old call location. Thirteen Django and 21 pandas locations changed their chosen witness. [Django's options filter](https://github.com/django/django/blob/bb4be85f88aa6535bcebf2cf2f7ea5661d8b45b5/django/contrib/gis/management/commands/ogrinspect.py#L125-L129) now reaches [a list traversal](https://github.com/django/django/blob/bb4be85f88aa6535bcebf2cf2f7ea5661d8b45b5/django/utils/inspect.py#L49-L51).

An independent CPython 3.12 AST visitor found 959 repeated comparison lines among 2,937 lines containing membership comparisons. The previous build missed 88 in Django and 122 in pandas. It counted one additional line in a [nested function definition](https://github.com/django/django/blob/bb4be85f88aa6535bcebf2cf2f7ea5661d8b45b5/django/contrib/admin/options.py#L2682-L2687). The revised build matched the AST line sets exactly. This checks syntactic repetition, with generator results conditional on consumption. Multiple operations on a single line cannot be distinguished. Collection type, dynamic dispatch, actual execution and cost require separate evidence.

To repeat the comparison after building both the package and native worker, run this in the repository root on Node 24. The pipe sends captured source directly to the local AST visitor.

```sh
set -o pipefail
node - ../django ../pandas <<'JS' | python3 -I engine/verify-python-membership.py
import {scanRepository} from "./dist/scan/repository.js";
import {parseScanScope, parseScannerSelection} from "./dist/scan/selection.js";
import {Session} from "./engine/incremental.mjs";
for (const root of process.argv.slice(2)) {
  const session = new Session();
  try {
    await scanRepository(root, {
      scope: parseScanScope([".py"]), selection: parseScannerSelection(["structural"]),
      async structuralBatch(files) {
        const {results} = await session.update(files, {workers: 2});
        return new Map(files.map(({path, source}, i) => {
          const reported = results[i].findings.filter(f => f.ruleId === "membership-in-loop")
            .map(f => f.location.startLine);
          console.log(JSON.stringify({path, source, reported}));
          return [path, results[i]];
        }));
      }
    });
  } finally { session.close(); }
}
JS
```

## Dividing small snapshots between workers

Swift Syntax had 8,090,514 bytes of Swift and only 16,208 bytes of C. With an 8 MiB budget per worker all the Swift went to one worker. The final scheduler divides that budget between available workers when the entire snapshot fits in 8 MiB. Larger snapshots retain 8 MiB chunks to amortize startup costs. Individual files are never split.

Four pairs per checkout compare the first per-language build to the revised scheduler on the same machine. The table shows medians. Reuse the command above with the first per-language build as baseline, the three roots below, and order 1, 0, 0, 1. See the split entries in the measurements.

| Checkout | First ms | Revised ms | First peak MiB | Revised peak MiB |
| --- | ---: | ---: | ---: | ---: |
| django | 2,052 | 1,678 | 186 | 185 |
| swift-syntax | 3,152 | 1,898 | 299 | 316 |
| rails | 2,401 | 1,857 | 242 | 237 |

All twelve results matched. A further pair per checkout against the combined worker, with the revised scheduler running first, matched all ten reports. The final entries record that single pass separately from the medians. Peak RSS fell on all ten checkouts. Vite, TypeScript and Cargo took longer in this pass. The sample does not isolate wall-clock regressions from host variation.

## Rust and Go parser coverage

The timings above predate the grammar patches. The [scheduler revision](https://github.com/morluto/smokinggun/commit/040d246d647f3c9ac4990b8162e0c51ead2eb102) is the baseline for this separate correctness check. Use the same Cargo and Gin revisions listed in worker-memory.json. Full capture includes test fixtures omitted by the runtime profile.

| Full checkout | Files | Previous partial | Revised partial | Newly complete | Findings in newly complete files |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cargo | 1,399 | 532 | 48 | 484 | 48 |
| Gin | 105 | 2 | 0 | 2 | 0 |

The Rust grammar previously rejected a macro named str, as in [Cargo's tests](https://github.com/rust-lang/cargo/blob/547f5f31a464845475af9b51faf3260e3c292762/tests/testsuite/build.rs#L41). The Go grammar required a type in [new calls with initial values](https://go.dev/blog/go1.26). Both changes are in the grammar source used to generate the native parser, the bundled Blood module and the standalone reference parser. No error nodes are hidden. The remaining Cargo cases include malformed rustfix fixtures and scripts with embedded manifest front matter.

All 970 files previously parsed completely retained identical ordered structural results. All 1,504 inputs agreed across native, portable and revised standalone parsers. The Rust and Go upstream parser suites passed 151 and 67 cases respectively. The SmokingGun corpus checks both recovered cases in files containing a known hotspot. Truncated macro delimiters and incomplete Go expressions still report partial coverage with no findings.

To reproduce the full checkout comparison, use capture from engine.mjs, then compare the structural portion of scanBloodBatch and Session.update with scanWithTreeSitter from each build for every captured input. Compare coverage and ordered findings, including paths and line numbers. On the runtime profile, Cargo's structural parse status changed from partial to complete with 570 policy findings in both runs. Its revised report digest excluding timings is `94df71b6c018d8f037ce743feedb7b75cad90233ed78624747257ac5a28e6472`. The Gin runtime profile omits its two affected test files.

## Named callback checks

The optional native graph was run against ESLint, Vite and TypeScript with two workers and the runtime profile. Run `node --max-old-space-size=1280 engine/scan.mjs /path/to/checkout 2 --calls` in both builds. Structural reports excluding timings and call coverage counters matched. The table counts candidate chains. A change to the selected witness can replace a chain, so the difference between columns is not the number of new callback sites.

| Checkout | Prior chains | Current chains | Named callback chains |
| --- | ---: | ---: | ---: |
| ESLint | 258 | 280 | 33 |
| Vite | 209 | 216 | 7 |
| TypeScript | 4,255 | 4,333 | 78 |

One [ESLint filter](https://github.com/eslint/eslint/blob/1f911d79da7333141dcb4cc2ab6cd57da2aa9a11/lib/rules/no-console.js#L221) passes isMemberAccessExceptAllowed, which calls isAllowed and [searches the allow list](https://github.com/eslint/eslint/blob/1f911d79da7333141dcb4cc2ab6cd57da2aa9a11/lib/rules/no-console.js#L89). Actual costs depend on reference count, allow-list length and short circuiting. In contrast, [this lookup](https://github.com/eslint/eslint/blob/1f911d79da7333141dcb4cc2ab6cd57da2aa9a11/lib/rules/capitalized-comments.js#L199) compares at most two elements under ordinary built-in semantics. It no longer serves as a variable-length witness. TypeScript's Search.includes is a project interface member, so its name alone no longer implies a linear search. TypeScript crossed four program partitions and lib/typescript.js exceeded the graph input limit. The graph remains partial and these counts do not measure runtime.

# Blood in the installed scanner

[Raw timings, checkout revisions and report digests](portable.json) compare the default repository scanner against [fd37a33](https://github.com/morluto/smokinggun/commit/fd37a33aca8ebc8ae6c317284f43cbed37ba42ce). Each process measures one scan of the runtime profile with the structural and Python scanners selected. This includes discovery, source capture, analysis and report generation. It excludes CLI startup, JS/TS type checking and the optional call graph.

| Checkout | Files discovered | Findings | Previous ms | Blood ms | Previous peak MiB | Blood peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| TypeScript 5.9.3 | 837 | 1,382 | 16,047 | 8,035 | 969 | 807 |
| Vite | 1,255 | 272 | 2,303 | 1,718 | 199 | 346 |
| pandas | 422 | 742 | 7,341 | 2,095 | 456 | 597 |
| ESLint | 454 | 212 | 1,874 | 1,187 | 168 | 297 |
| Django | 933 | 1,223 | 6,123 | 2,340 | 204 | 323 |
| VS Code | 10,572 | 9,542 | 53,720 | 24,721 | 659 | 849 |

The complete serialized results matched after removing only report.timings. These are single runs on a shared Linux host, Node 24.24.0, each in a fresh process with the reference first. Filesystem caching and host load can affect timings. RSS includes the host and threads. The portable build used more peak memory in five of these six runs. At most two threads receive up to 8 MiB of source each, except a single larger file. This limits extra source copies. It does not cap tree or compiler memory.

## TypeScript module and Kotlin script discovery

[Measurements](source-coverage.json) compare the default runtime profile with the same checkouts at d9e0562. Each run used a fresh Node process pinned to two CPUs. Times and peak RSS are single observations, so they do not establish a speedup.

| Checkout | Files analyzed before | Files analyzed after | New findings | New partial parses |
| --- | ---: | ---: | ---: | ---: |
| VS Code | 10,572 | 10,647 | 30 | 0 |
| Ktor | 1,699 | 1,868 | 1 | 1 |
| kotlinx.coroutines | 399 | 441 | 0 | 1 |
| Vite | 1,253 | 1,256 | 0 | 0 |
| Vitest | 614 | 615 | 0 | 0 |
| ESLint | 454 | 454 | 0 | 0 |
| Django | 933 | 933 | 0 | 0 |

Use `scanRepository(root, {selection: parseScannerSelection(["structural"]), scope: entireScanRoot()})` after building each revision. Compare the full `policyFindings` array and partial-parse diagnostics after excluding the three added extensions. All 11,427 original findings and 246 original partial-parse diagnostics matched exactly. The digest covers `JSON.stringify` of the preserved findings in order. The two additional partial parses are Kotlin settings scripts.

[VS Code](https://github.com/microsoft/vscode/blob/dc8a5bd88b01231e5f400c2d6e9b15b80ba60e62/extensions/copilot/script/setup/getEnv.mts#L80) searches environment keys for each input line. [Ktor](https://github.com/ktorio/ktor/blob/9e23fdd59899757c87b2c282f31adc4b849e7512/ktor-compiler-plugin/build.gradle.kts#L178-L182) searches classpath files for each library. Both are structural candidates. Actual runtime costs depend on input sizes and early exits.

For a separate parity check, take regular files from `git ls-files -z '*.mts' '*.cts' '*.kts'` in the seven checkouts with tracked aliases, including Microsoft TypeScript. Hash `JSON.stringify` of the ordered array of `{path, source}` with UTF-8 source. Compare each native `Session.update` result and each structural entry from `scanBloodBatch` with `scanWithTreeSitter`. All 339 results matched, including three partial parses and 61 findings. This check includes auxiliary files excluded by the runtime profile.

## Reusing source digests

A native session can receive the same file objects on every keystroke. Rehashing all their strings consumed CPU even when no parser ran. For the last successful snapshot the session keeps a weak map from each input object to its exact text and digest. A hit requires both the same object and equal string content. Changes to the path still go through the path cache. A failed update never commits the new map. Closing the session discards it. Mutating a retained input object can keep its previous string alive until the next successful update or close.

[Paired results](input-reuse.json) compare fc7ac8f and the revised session on Linux. We collected structural and Python results and disabled the optional call graph. Median times in milliseconds cover the complete update, including detached output copies. Discovery and validation are outside the timer.

| Checkout | Files | Unchanged | One edit | Fresh wrappers |
| --- | ---: | ---: | ---: | ---: |
| Django | 911 | 19.91 → 8.75 | 17.70 → 10.80 | 17.02 → 20.12 |
| pandas | 390 | 19.52 → 5.03 | 20.66 → 6.80 | 18.98 → 19.30 |
| ESLint | 454 | 7.28 → 2.91 | 9.45 → 3.92 | 6.45 → 6.92 |
| Cargo | 355 | 10.68 → 3.45 | 10.71 → 4.94 | 11.36 → 10.16 |

Each case used four warmups followed by 16 measurements per process, running the two builds in both orders. All four snapshot digests and ordered result sequences matched across builds. Only the edited file was parsed on an edit. The other cases parsed zero files. Fresh objects miss the weak map and still pay for its bookkeeping. This optimization targets in-memory clients that reuse input objects. It does not speed up a one-shot CLI scan.

Build both revisions. Run the following in fresh processes, once as written and once with the absolute path to the baseline's engine/incremental.mjs in INPUT_SESSION. Repeat in reverse order. The JSON includes the original input digest, a digest of the sequence of output digests, all 768 timings grouped by round, and process order. Each p90 is the 29th ordered sample out of 32. Peak RSS covers the benchmark host. The recorded runs loaded already captured inputs, while the reproduction command also includes capture in its process peak.

```sh
taskset -c 0,1 node engine/benchmark-inputs.mjs ../django .py
taskset -c 0,1 node engine/benchmark-inputs.mjs ../pandas .py
taskset -c 0,1 node engine/benchmark-inputs.mjs ../eslint
taskset -c 0,1 node engine/benchmark-inputs.mjs ../cargo
```

## Swift file order

The previous scanner returned one nested-loop finding on the first input and zero on the third, identical input. It reported the third parse as partial. The middle file is valid Swift with a raw string interpolation.

```swift
// first.swift and last.swift
let z = #filePath
for x in xs { for y in ys {} }

// raw.swift
let y = #"a \#(x)"#
```

The pinned external scanner requests zero elements when allocating its state and leaves the previous raw-string state untouched on empty deserialization. Both Blood builds patch a build-local copy. In the SwiftSyntax checkout, 54 files that had been partial became complete. All 85 old findings remained. All 55 additional findings came from those 54 files. Replaying **every one of the 462 inputs** in its own reference process produced the same full result digest as portable and native Blood, including the remaining partial coverage. This check used V8's baseline compiler on both sides because optimizing the old Swift grammar exhausted the available memory. The isolated run includes child startup and is only a correctness check. Its RSS measures the parent alone.

## Python edit retention

The native call worker used to discard all 390 Python inputs when the pandas graph exceeded 8 MiB. After retaining a bounded prefix, each of three edits sent 81 files (about 1.88 MB of source) instead of 390 (10.19 MB). Both builds re-resolved all 390 files and parsed only the edited one. Median update time fell from 423 to 99 ms. Peak host RSS was 373,088 and 367,076 KiB. The initial graph took 901 and 1,296 ms respectively. All five ordered output digests matched, including the unchanged refresh and the three edits that alternately add and remove a call to sorted.

## Reproduction

Build both checkouts with pnpm build. Set BASE to the absolute path of the reference checkout. For the edit probe, build both native workers as described in the [engine guide](../README.md). With the pinned target checkouts next to this repository, run from the SmokingGun root.

```sh
node --max-old-space-size=1024 engine/benchmark-portable.mjs "$BASE" ../TypeScript ../vite ../pandas ../eslint ../django ../vscode
ISOLATE_REFERENCE=1 node --liftoff-only --max-old-space-size=1024 engine/benchmark-portable.mjs "$BASE" ../swift-syntax
CALL_SESSION="$BASE/engine/incremental.mjs" node --max-old-space-size=1536 engine/benchmark-reuse.mjs ../pandas pandas/core/algorithms.py 3 > /tmp/pandas-before.json
CALL_EXPECTED=/tmp/pandas-before.json node --max-old-space-size=1536 engine/benchmark-reuse.mjs ../pandas pandas/core/algorithms.py 3
```

# Call analysis after a single edit

[Measurements and output digests](call-reuse.json) compare with the merged [Blood engine at 43e75a2](https://github.com/morluto/smokinggun/commit/43e75a2342f938af778fb065b5a571b024234cbb). The optional session API ran on the normal runtime profile in separate Node 24 processes. Times include hashing, native work, graph construction, worker communication and copying results. Discovery, initial structural scanning and verification are outside the timer. No target code ran.

| Checkout | Selected files | Edits | Baseline median | New median | Files in rebuilt groups per edit | Files sent with source per edit |
| -------- | -------------: | ----: | --------------: | ---------: | -------------------------------: | ------------------------------: |
| VS Code  |         10,572 |     2 |       80,012 ms | 6,257.5 ms |                              745 |                     745, then 1 |
| Django   |            933 |     5 |          877 ms |      34 ms |                              911 |                               1 |
| ESLint   |            454 |    18 |      2,485.5 ms | 1,539.5 ms |                              454 |    1 twice, then 454, repeating |

The first graph, an unchanged refresh and every edit matched across builds for all 31 observations. Each digest covers the ordered structural results, Python map entries, hotspot chains and complete call coverage object. The harness alternately appends a repeated call to an expensive-looking operation and replaces it with an unrecognized operation in memory. It verifies the extra chain appears and disappears. Each edit reparsed one file. This exercises invalidation, without establishing that the model finds every real hotspot.

VS Code’s first graph used 10,465 relevant files. Its two edits sent 8,384,966 and 23,586 source bytes. A different edit can shift many boundaries. ESLint has a single JS program, so each edit still requires a full program rebuild. Django relinks the Python graph using cached file-local summaries. In a separate nine-refresh check on VS Code the median unchanged time was 398 ms before and 405 ms after. Each run included at least one refresh above 900 ms. No speedup is claimed for unchanged snapshots.

## Memory tradeoff

The first implementation kept a warm compiler until idle. Over 18 ESLint edits peak host RSS reached 910,928 KiB. Retiring the worker after 8 MiB of cumulative JS/TS compilation brought that to 683,456 KiB. This is still 31% above the baseline of 523,200 KiB. Each restart required another full transfer. Mean edit time including these restarts was 1,724.5 ms versus 2,456.1 ms before. Peak host RSS includes worker threads and excludes native child processes. These sequential samples on a shared machine measure the selected edits only. They do not establish a general speedup.

## Reproduction

Build both revisions and check out the repository commits in the JSON. From the candidate engine directory, run the following pair for each checkout. The last two arguments are edit count and unchanged refresh count. Use the same Node version and heap limit on both sides.

```sh
compare_session() {
  CALL_SESSION=/path/to/43e75a2/engine/incremental.mjs node --max-old-space-size=1536 benchmark-reuse.mjs "$@" > /tmp/before.json
  CALL_EXPECTED=/tmp/before.json node --max-old-space-size=1536 benchmark-reuse.mjs "$@"
}
compare_session /path/to/vscode src/vs/base/common/uri.ts 2 1
compare_session /path/to/django django/apps/config.py 5 1
compare_session /path/to/eslint lib/rules/indent.js 18 1
compare_session /path/to/vscode src/vs/base/common/uri.ts 0 9
```

The JSON stores per-run timings and counters in sample order. Digests, chain counts and native parse counts are shared after comparison. The two refresh arrays come from the separate unchanged run. The uncapped memory measurement is from the intermediate implementation, before adding the cumulative compilation limit.

# Reusing parsed JS and TS files in the native call worker

An edit used to transfer only the changed text but parse every file in the affected TypeScript program. The worker now keeps syntax trees in a weak map keyed by retained input objects. A hit requires the same resolved path and text. A request for a new source file bypasses the cache. The worker builds a fresh program, type checker and call graph against the current snapshot. This keeps a new dependency, a removed declaration or a changed override visible to an unchanged caller. The existing worker retirement policy still applies. There is no syntax cache in the installed CLI. The call worker bypasses syntax reuse for batches rebuilding multiple JS/TS programs. Input objects stay live until the end of a batch, so weak keys alone would retain earlier programs’ syntax while later ones compile.

[Samples, revisions and output digests](typescript-syntax.json) compare the [previous build](https://github.com/morluto/smokinggun/commit/d9e05625341507c8dae6b0e39a48ed91f82bc1d4) with syntax reuse on shared Linux, Node 24.24.0. Each of three fresh processes per build ran an initial graph, an unchanged update and six in-memory edits. The candidate ran second, first, then second. The tables in the sample file follow that phase order. All 48 paired results matched, including structural results, ordered hotspots and coverage.

| Edited path | Files in rebuilt program | Median edit ms | Median peak host MiB | Initial graph ms |
| --- | ---: | ---: | ---: | ---: |
| ESLint lib/cli.js | 454 | 1,584 → 961 | 603 → 470 | 2,974 → 3,033 |
| Vite packages/vite/src/node/config.ts | 1,253 | 1,700.5 → 910.5 | 683 → 533 | 3,305 → 2,876 |

Each row compares 18 edits per build. Peak memory and initial graph times use the median across three processes. Host RSS includes worker threads and excludes native child processes. The edit median and peak RSS fell in all six pairs. Timings include worker restarts. The first graph has no cached syntax, and startup timings varied in both directions. The recorded parses field counts native structural parses. Graph file counts describe the scope of relinking, including files whose TypeScript syntax was reused.

The ESLint and Vite samples measure the single-program implementation at [48db086](https://github.com/morluto/smokinggun/commit/48db08604b9a7184fd95097812987e927b2c92e8), before normalizing Windows paths and adding the multi-program bypass. A separate cold graph on TypeScript 5.9.3 as the analysis engine and the TypeScript repository as input exposed the retention problem. In two trials the unrestricted cache peaked at 1,176 and 1,020 MiB. Bypassing it for multi-program batches peaked at 985 and 999 MiB. The second baseline trial and retries were killed on the shared host. With Node flags `--max-old-space-size=512 --max-semi-space-size=4` the baseline and revised graph completed in 15,737 and 17,170 ms at 590 and 587 MiB respectively. The unrestricted variant was killed in that run. All completed runs on that checkout agreed on the result digest. These small samples do not establish a speedup on the compiler checkout.

Build both revisions separately. From the candidate checkout, run with each recorded root and edited path. The benchmark edits only the captured source in memory.

```sh
CALL_SESSION="$baseline/engine/incremental.mjs" node engine/benchmark-reuse.mjs "$root" "$path" 6 1 > "$scratch/baseline.json"
CALL_EXPECTED="$scratch/baseline.json" node engine/benchmark-reuse.mjs "$root" "$path" 6 1
```

# Dispatch and integration checks

[Raw parity results](main-parity.json) compare with a separately compiled [main at 4890de4](https://github.com/morluto/smokinggun/commit/4890de42def6049bdb375e9c1897335b55360dfa). All 20,963 ordered structural results and 2,952 Python semantic results matched. This includes 80 partial structural results. The oracle compares coverage, locations, identifiers and finding contents. The call graph is additional evidence and has no equivalent on main.

The graph tests exhaust the 64 possible directed graphs on three labeled vertices without self edges, once in Python and once in TypeScript. They independently enumerate simple paths from vertex 0 to the sole operation in vertex 2 and compare reachability and minimum chain length. Separate fixtures cover multiple dispatch targets, cycles, imports, edits, parameter shadowing, deferred bodies, custom lookup, literal dictionary membership and partition cuts. These checks do not establish precision or recall for arbitrary source.

## Cost of optional analysis at [01dc7c6](https://github.com/morluto/smokinggun/commit/01dc7c65aa5666a838b0cf7375fa260104946439)

These measurements include the fixes to JS execution context and Python coroutine resolution. The subsequent ordering fix sorts Python files before graph construction to keep equal-length witnesses stable across input permutations.

[ESLint and Django samples](dispatch.json) use three pairs of fresh processes with alternating order. The command is node benchmark-calls.mjs from engine with the two checkout paths. Both modes run the structural and Python scanners with four workers. Wall time includes discovery, startup, IPC and writing JSON. Every report matches across both modes after removing timings. The sidecar also matches across repeats. Source digests identify the runtime profile, which excludes some files from the larger parity set. The benchmark ran in a shared container, so treat small timing differences cautiously.

| Runtime profile     | Without calls | With calls | Candidate chains | With method edges | Unresolved sites |
| ------------------- | ------------: | ---------: | ---------------: | ----------------: | ---------------: |
| ESLint median       |       1.084 s |    3.099 s |              258 |                23 |            8,196 |
| Django median       |       1.723 s |    2.542 s |              113 |                73 |           21,619 |
| VS Code single pair |      15.019 s |   82.980 s |            5,186 |             1,033 |          663,207 |

Django includes 106 Python chains. One templated JS file failed syntax analysis. The count of unresolved sites describes analyzed regions, excluding skipped scopes. Neither timing measures the cost of executing target code.

[VS Code](vscode-dispatch.json) used one baseline followed by one call scan, each in a fresh process with four workers and a 1,536 MiB V8 old-space setting. Run node --max-old-space-size=1536 scan.mjs /path/to/vscode 4 --python, then add --calls. Reports were equal after removing timings. Both commands exited 3 for partial structural coverage. A preliminary unpartitioned graph process was killed after 147 seconds. The bounded graph used 17 JS/TS partitions. It found 63 chains containing a multiple-target edge. Cuts can hide import or override relationships. Neither the failure cause nor a speedup over the unpartitioned graph can be inferred from this pair.

## Reviewing the witnesses

- [ESLint indent.js](https://github.com/eslint/eslint/blob/1f911d79da7333141dcb4cc2ab6cd57da2aa9a11/lib/rules/indent.js#L971) calls setDesiredOffsets inside iteration. The method calls findLastNotAfter at line 390. Its backward loop at line 158 stops at the first populated slot. Contiguous and sparse data have different costs.
- [Django AdminSite](https://github.com/django/django/blob/bb4be85f88aa6535bcebf2cf2f7ea5661d8b45b5/django/contrib/admin/sites.py#L68) initializes its registry as a dictionary. Treating all membership as a linear scan produced two misleading chains. Tracking the initializer removed both. The remaining [get_ordering_field example](https://github.com/django/django/blob/bb4be85f88aa6535bcebf2cf2f7ea5661d8b45b5/django/contrib/admin/views/main.py#L396) reaches a string check only after failed field and attribute resolution.
- [VS Code watcher registration](https://github.com/microsoft/vscode/blob/4b2e229d9eecadaab4b4c2825906a0c2a4ae8f68/extensions/copilot/src/platform/workspaceChunkSearch/node/codeSearch/externalIngestIndex.ts#L968) calls addWatchersFolder. A path to URI formatting and indexOf runs through a catch block. This is a counterexample to interpreting a reachable sink as work performed on every iteration.

---

# Persistent worker evaluation

Compared with [5305448](https://github.com/morluto/smokinggun/commit/53054484f83a86b209ef25cfdf80c2f36dad74de), on the same 3,054-file Django snapshot. The host, worker count (four) and captured strings were held fixed. Each sequence started with an initial scan and a no-op refresh. The first edit appended a sort inside a loop to django/apps/config.py. The next four changed one ASCII digit in its comment. Samples include hashing, worker time and returning copied results. They exclude filesystem discovery. The native session also returns Python semantic results. Source byte counts exclude protocol headers.

| Metric                             | Earlier engine | Persistent engine |
| ---------------------------------- | -------------: | ----------------: |
| Files parsed per edit              |          2,097 |                 1 |
| Median of five edits               |    1,602.43 ms |          62.44 ms |
| Source payload on first edit       |   19,150,159 B |          11,506 B |
| Source payload on subsequent edits |   19,150,159 B |               1 B |
| Unchanged snapshot                 |       87.99 ms |          68.24 ms |

The median improvement was 25.7× on this high fan-out edit. The first edit missed the bounded tree cache. Four subsequent edits reused a tree. Hashing and copying results still scale with the snapshot. These measurements do not include optional call analysis or imply a similar speedup for arbitrary repositories.

[Session results](django-session.json) and [corpus results](session-parity.json) show zero differences against the original TypeScript implementation across 20,963 structural inputs and 2,952 Python semantic inputs. The nine Python files outside Django were in VS Code. Each edited Django result was checked against the reference scanner on the changed file and the unchanged reference results elsewhere. See [instructions](../README.md) for the test harnesses.

## Call analysis

The ESLint runtime profile produced [238 candidate call sites](eslint-calls.json) in 444 JS/TS files. The checker resolved 2,974 direct calls under the supported rules and left 8,929 unresolved. This is partial coverage. In [accessor-pairs.js](https://github.com/eslint/eslint/blob/1f911d79da7333141dcb4cc2ab6cd57da2aa9a11/lib/rules/accessor-pairs.js#L241), the accessor search calls areEqualKeys, which invokes areEqualTokenLists on two arrays. Its loop at line 47 can inspect every token when lengths agree. String keys avoid that loop. This is a concrete path to investigate, with no evidence here of runtime frequency.

---

# Historical evaluation of the first Blood prototype

The baseline is [7e00882](https://github.com/morluto/smokinggun/commit/7e008828ec3abc88b5f53ebedeb18689a3b76554). The runs use the same source text in both implementations, with independent builds of the TypeScript detector and native worker. The original finding constructor supplied the baseline's messages and IDs. The candidate exposes the same presentation code in a common factory. The worker performs its own rule selection.

## Repository scans

One run per column on each checkout using the normal runtime profile and structural scanner selection. Time includes source capture, inventory, Git identity checks, reporting, and, for the first native pass, dependency discovery. A second native pass reuses the same in-memory session but still discovers, reads, hashes, and reports files. Every report field except timings matched, including coverage, diagnostics, and representative findings. The full untruncated policy results matched as well.

| Checkout                                                                                     | Policy findings | Original | Native with index | Speedup | Native unchanged |
| -------------------------------------------------------------------------------------------- | --------------: | -------: | ----------------: | ------: | ---------------: |
| [ESLint](https://github.com/eslint/eslint/tree/1f911d79da7333141dcb4cc2ab6cd57da2aa9a11)     |             212 |  1.384 s |           0.516 s |   2.68× |          0.187 s |
| [Django](https://github.com/django/django/tree/bb4be85f88aa6535bcebf2cf2f7ea5661d8b45b5)     |             855 |  2.248 s |           1.031 s |   2.18× |          0.861 s |
| [VS Code](https://github.com/microsoft/vscode/tree/4b2e229d9eecadaab4b4c2825906a0c2a4ae8f68) |           9,538 | 48.141 s |          23.344 s |   2.06× |          8.965 s |

The proposed 3× cold and 10× warm goals were missed on these repository scans. The comparison uses a fresh engine session with potentially warm filesystem caches. Time spent in the host limits the benefit from skipping all native work.

## Memory

Separate fresh-process runs over all supported files, without the incremental graph. The columns are peak sampled combined resident memory in MiB.

| Checkout | Original | Native with four workers | Reduction |
| -------- | -------: | -----------------------: | --------: |
| ESLint   |    276.3 |                    174.9 |     36.7% |
| Django   |    251.0 |                    187.3 |     25.4% |
| VS Code  |  3,667.5 |                  1,407.6 |     61.6% |

Only VS Code met the proposed 50% memory reduction. These measurements include the captured source strings and the native transport buffers. They do not measure long-lived session retention.

## Interpretation

The machine ran Linux x86-64 on a Xeon Platinum 8573C with nine visible CPUs, Node 24.24.0, Blood 0.0.24, and Clang 19.1.7. Some checks and measurements ran concurrently in the shared environment. Treat the results as directional, especially the single repository and memory samples. The four-worker comparison bundles parallelism, native parsing and the visitor rewrite. The single-worker column helps separate these effects, but cannot isolate the contribution of the language alone.

See [build and comparison instructions](../README.md). Raw JSON includes run order within each mode, input digests, file counts and timing samples. The broader detector workload includes tests and fixtures outside the normal runtime profile. It has different totals from the repository report workload.

## Structural detector measurements

Median wall time across three trials per mode. The single-worker comparison also includes native process startup and transfers. The original runs sequentially.

| Checkout |  Files | Findings | Partial | Original | One native | Four native | Four-worker gain |
| -------- | -----: | -------: | ------: | -------: | ---------: | ----------: | ---------------: |
| eslint   |  1,490 |      362 |       8 |  4.691 s |    3.025 s |     0.958 s |            4.90× |
| django   |  3,054 |    1,360 |       3 |  6.313 s |    3.937 s |     1.699 s |            3.71× |
| vscode   | 16,419 |   17,514 |      69 | 94.281 s |   56.400 s |    20.364 s |            4.63× |

All 20,963 files agreed on coverage and ordered findings, including 80 partial parses. Neither engine produced unavailable coverage. These are tests of agreement with the existing implementation. They do not establish that every reported hotspot is real.

## In-memory updates

One sample per case. The initial session builds the dependency index. The unchanged and edit runs include hashing and graph invalidation but exclude rediscovery and reading the snapshot.

| Checkout | First index |  Unchanged | Single edit | Files rescanned |
| -------- | ----------: | ---------: | ----------: | --------------: |
| eslint   |  1,175.5 ms |    38.4 ms |     49.6 ms |               1 |
| django   |  1,896.5 ms |    65.6 ms |  1,356.1 ms |           2,097 |
| vscode   | 24,082.8 ms | 1,034.8 ms |  1,239.8 ms |               1 |

The edits introduce one sort inside a loop. Both a fresh native scan and the original detector on the edited file verified the incremental results. Django's apps/config.py edit invalidated 2,097 files. Dependency fan-out can consume most of the speedup. The current four structural rules are file-local, so a future implementation could reuse their local results while invalidating only cross-file summaries.

A clean rebuild after relocating the ignored compiler directory changed the worker binary. Its decoded results matched the benchmark worker across all three checkouts in a separate three-worker comparison.
