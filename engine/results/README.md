# Evaluation of the Blood prototype

The baseline is [7e00882](https://github.com/morluto/smokinggun/commit/7e008828ec3abc88b5f53ebedeb18689a3b76554). The runs use the same source text in both implementations, with independent builds of the TypeScript detector and native worker. The original finding constructor supplied the baseline's messages and IDs. The candidate exposes the same presentation code in a common factory. The worker performs its own rule selection.

## Repository scans

One run per column on each checkout using the normal runtime profile and structural scanner selection. Time includes source capture, inventory, Git identity checks, reporting, and, for the first native pass, dependency discovery. A second native pass reuses the same in-memory session but still discovers, reads, hashes, and reports files. Every report field except timings matched, including coverage, diagnostics, and representative findings. The full untruncated policy results matched as well.

| Checkout | Policy findings | Original | Native with index | Speedup | Native unchanged |
|---|---:|---:|---:|---:|---:|
| [ESLint](https://github.com/eslint/eslint/tree/1f911d79da7333141dcb4cc2ab6cd57da2aa9a11) | 212 | 1.384 s | 0.516 s | 2.68× | 0.187 s |
| [Django](https://github.com/django/django/tree/bb4be85f88aa6535bcebf2cf2f7ea5661d8b45b5) | 855 | 2.248 s | 1.031 s | 2.18× | 0.861 s |
| [VS Code](https://github.com/microsoft/vscode/tree/4b2e229d9eecadaab4b4c2825906a0c2a4ae8f68) | 9,538 | 48.141 s | 23.344 s | 2.06× | 8.965 s |

The proposed 3× cold and 10× warm goals were missed on these repository scans. The comparison uses a fresh engine session with potentially warm filesystem caches. Time spent in the host limits the benefit from skipping all native work.

## Memory

Separate fresh-process runs over all supported files, without the incremental graph. The columns are peak sampled combined resident memory in MiB.

| Checkout | Original | Native with four workers | Reduction |
|---|---:|---:|---:|
| ESLint | 276.3 | 174.9 | 36.7% |
| Django | 251.0 | 187.3 | 25.4% |
| VS Code | 3,667.5 | 1,407.6 | 61.6% |

Only VS Code met the proposed 50% memory reduction. These measurements include the captured source strings and the native transport buffers. They do not measure long-lived session retention.

## Interpretation

The machine ran Linux x86-64 on a Xeon Platinum 8573C with nine visible CPUs, Node 24.24.0, Blood 0.0.24, and Clang 19.1.7. Some checks and measurements ran concurrently in the shared environment. Treat the results as directional, especially the single repository and memory samples. The four-worker comparison bundles parallelism, native parsing and the visitor rewrite. The single-worker column helps separate these effects, but cannot isolate the contribution of the language alone.

See [build and comparison instructions](../README.md). Raw JSON includes run order within each mode, input digests, file counts and timing samples. The broader detector workload includes tests and fixtures outside the normal runtime profile. It has different totals from the repository report workload.

## Structural detector measurements

Median wall time across three trials per mode. The single-worker comparison also includes native process startup and transfers. The original runs sequentially.

| Checkout | Files | Findings | Partial | Original | One native | Four native | Four-worker gain |
|---|---:|---:|---:|---:|---:|---:|---:|
| eslint | 1,490 | 362 | 8 | 4.691 s | 3.025 s | 0.958 s | 4.90× |
| django | 3,054 | 1,360 | 3 | 6.313 s | 3.937 s | 1.699 s | 3.71× |
| vscode | 16,419 | 17,514 | 69 | 94.281 s | 56.400 s | 20.364 s | 4.63× |

All 20,963 files agreed on coverage and ordered findings, including 80 partial parses. Neither engine produced unavailable coverage. These are tests of agreement with the existing implementation. They do not establish that every reported hotspot is real.

## In-memory updates

One sample per case. The initial session builds the dependency index. The unchanged and edit runs include hashing and graph invalidation but exclude rediscovery and reading the snapshot.

| Checkout | First index | Unchanged | Single edit | Files rescanned |
|---|---:|---:|---:|---:|
| eslint | 1,175.5 ms | 38.4 ms | 49.6 ms | 1 |
| django | 1,896.5 ms | 65.6 ms | 1,356.1 ms | 2,097 |
| vscode | 24,082.8 ms | 1,034.8 ms | 1,239.8 ms | 1 |

The edits introduce one sort inside a loop. Both a fresh native scan and the original detector on the edited file verified the incremental results. Django's apps/config.py edit invalidated 2,097 files. Dependency fan-out can consume most of the speedup. The current four structural rules are file-local, so a future implementation could reuse their local results while invalidating only cross-file summaries.

A clean rebuild after relocating the ignored compiler directory changed the worker binary. Its decoded results matched the benchmark worker across all three checkouts in a separate three-worker comparison.
