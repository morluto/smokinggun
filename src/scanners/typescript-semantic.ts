import {existsSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {Worker} from "node:worker_threads";
import {z} from "zod";
import {Protocol, type FindingV2, type ProblemV1} from "../protocol/index.js";
import type {TypeScriptSourceInput, TypeScriptIndexResult} from "../context/index.js";

export const semanticScannerId = "smokinggun.typescript-semantic";
export const semanticScannerVersion = "1.0.0";
const semanticWorkerOldGenerationLimitMb = 768;

export type TypeScriptSemanticResult = TypeScriptIndexResult & {
  readonly findings: ReadonlyArray<FindingV2>;
};

const workerResultSchema = z.strictObject({
  result: z.union([
    z.strictObject({
      state: z.enum(["complete", "partial"]),
      index: Protocol.contextIndex,
      diagnostics: z.array(Protocol.problem),
      findings: z.array(Protocol.finding),
    }),
    z.strictObject({
      state: z.literal("unavailable"),
      diagnostics: z.array(Protocol.problem),
      findings: z.array(Protocol.finding),
    }),
  ]),
});

/** Run TypeScript analysis in an isolated worker so process signals can stop CPU-bound compiler work. */
export async function scanTypeScript(
  root: string,
  files: ReadonlyArray<string>,
  signal?: AbortSignal,
): Promise<TypeScriptSemanticResult> {
  signal?.throwIfAborted();
  const workerUrl = new URL("./typescript-semantic-worker.js", import.meta.url);
  if (!existsSync(fileURLToPath(workerUrl)))
    return (await import("./typescript-analysis.js")).scanTypeScriptSynchronously(root, files, signal);
  try {
    return await runTypeScriptWorker(workerUrl, root, files, signal);
  } catch (cause: unknown) {
    if (signal?.aborted) throw cause;
    return {state: "unavailable", diagnostics: [workerFailureProblem(cause)], findings: []};
  }
}

/** Analyze only source text retained by the host-owned immutable snapshot. */
export async function scanTypeScriptSnapshot(
  root: string,
  sources: ReadonlyArray<TypeScriptSourceInput>,
  signal?: AbortSignal,
): Promise<TypeScriptSemanticResult> {
  signal?.throwIfAborted();
  const workerUrl = new URL("./typescript-semantic-worker.js", import.meta.url);
  if (!existsSync(fileURLToPath(workerUrl)))
    return markSnapshotProjectContextPartial(
      (await import("./typescript-analysis.js")).scanTypeScriptSnapshotSynchronously(root, sources, signal),
    );
  try {
    return markSnapshotProjectContextPartial(await runTypeScriptWorker(workerUrl, root, [], signal, sources));
  } catch (cause: unknown) {
    if (signal?.aborted) throw cause;
    return {state: "unavailable", diagnostics: [workerFailureProblem(cause)], findings: []};
  }
}

function markSnapshotProjectContextPartial(result: TypeScriptSemanticResult): TypeScriptSemanticResult {
  if (result.state === "unavailable") return result;
  const diagnostic: ProblemV1 = {
    schemaVersion: "smokinggun.problem.v1",
    code: "typescript-project-context-partial",
    message:
      "TypeScript sources were analyzed from immutable bytes without a captured project configuration or library set.",
    recovery:
      "Treat type resolution as partial until tsconfig, project references, and compiler libraries enter the snapshot.",
  };
  return {
    ...result,
    state: "partial",
    diagnostics: [...result.diagnostics, diagnostic],
    index: {
      ...result.index,
      coverage: {
        ...result.index.coverage,
        parseStatus: "partial",
        reason: diagnostic.message,
      },
    },
  };
}

function runTypeScriptWorker(
  workerUrl: URL,
  root: string,
  files: ReadonlyArray<string>,
  signal?: AbortSignal,
  sources?: ReadonlyArray<TypeScriptSourceInput>,
): Promise<TypeScriptSemanticResult> {
  return new Promise((resolveResult, rejectResult) => {
    const worker = new Worker(workerUrl, {
      workerData: {root, files, ...(sources === undefined ? {} : {sources})},
      execArgv: withoutWorkerHeapOverrides(process.execArgv),
      resourceLimits: {maxOldGenerationSizeMb: semanticWorkerOldGenerationLimitMb},
    });
    let settled = false;
    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      action();
    };
    const onAbort = (): void => {
      void worker.terminate();
      settle(() => rejectResult(new Error("TypeScript semantic analysis was cancelled.")));
    };
    signal?.addEventListener("abort", onAbort, {once: true});
    worker.once("message", (message: unknown) => {
      const parsed = workerResultSchema.safeParse(message);
      if (!parsed.success) {
        settle(() => rejectResult(new Error("TypeScript semantic analysis returned an invalid worker result.")));
        return;
      }
      settle(() => resolveResult(parsed.data.result));
    });
    worker.once("messageerror", (cause) => settle(() => rejectResult(cause)));
    worker.once("error", (cause) => settle(() => rejectResult(cause)));
    worker.once("exit", (code) => {
      settle(() => rejectResult(new Error(`TypeScript semantic worker exited without a result (code ${code}).`)));
    });
  });
}

function withoutWorkerHeapOverrides(arguments_: ReadonlyArray<string>): string[] {
  const result: string[] = [];
  let skipValue = false;
  for (const argument of arguments_) {
    if (skipValue) {
      skipValue = false;
      continue;
    }
    if (
      argument === "--max-old-space-size" ||
      argument === "--max-old-space-size-percentage" ||
      argument.startsWith("--max-old-space-size=") ||
      argument.startsWith("--max-old-space-size-percentage=")
    ) {
      skipValue = !argument.includes("=");
      continue;
    }
    result.push(argument);
  }
  return result;
}

function workerFailureProblem(cause: unknown): ProblemV1 {
  const detail = cause instanceof Error ? cause.message : "Unknown TypeScript semantic worker failure.";
  const reachedMemoryLimit = detail.includes("memory limit");
  return {
    schemaVersion: "smokinggun.problem.v1",
    code: reachedMemoryLimit ? "typescript-semantic-resource-limit" : "typescript-semantic-worker-failed",
    message: reachedMemoryLimit
      ? "TypeScript semantic analysis exceeded its worker memory limit."
      : "TypeScript semantic analysis worker failed.",
    detail,
    recovery: "Use a narrower --only scope or rerun with --scanner structural.",
  };
}
