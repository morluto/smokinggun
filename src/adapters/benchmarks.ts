import {createHash} from "node:crypto";
import {z} from "zod";
import {Protocol, type BenchmarkImportV2, type BenchmarkRecordV2, type ProblemV1} from "../protocol/index.js";
import {stableJson} from "../serialization.js";

export type BenchmarkTool = BenchmarkRecordV2["tool"];

type WithoutRawArtifact = {readonly rawArtifact?: never; readonly rawArtifactDigest?: never};
type WithRawArtifact = {readonly rawArtifact: string; readonly rawArtifactDigest?: string};

export type BenchmarkImportOptions = {readonly tool: BenchmarkTool} & (WithoutRawArtifact | WithRawArtifact);

/** Import one standard benchmark JSON document while preserving whether values are raw observations or summaries. */
export function importBenchmark(input: unknown, options: BenchmarkImportOptions): BenchmarkImportV2 | ProblemV1 {
  const records =
    options.tool === "hyperfine"
      ? importHyperfine(input, options)
      : options.tool === "pyperf"
        ? importPyperf(input, options)
        : options.tool === "google-benchmark"
          ? importGoogleBenchmark(input, options)
          : options.tool === "criterion"
            ? importCriterion(input, options)
            : importJmh(input, options);
  if ("code" in records) return records;
  const result = {
    schemaVersion: "smokinggun.benchmark-import.v2" as const,
    tool: options.tool,
    records,
    ...(options.rawArtifact === undefined ? {} : {rawArtifact: options.rawArtifact}),
    ...(options.rawArtifactDigest === undefined ? {} : {rawArtifactDigest: options.rawArtifactDigest}),
  };
  const parsed = Protocol.benchmarkImport.safeParse(result);
  return parsed.success
    ? parsed.data
    : problem(
        "invalid-benchmark-import",
        "The normalized benchmark result did not satisfy its protocol contract.",
        "Check the source benchmark JSON and importer version.",
      );
}

function importHyperfine(input: unknown, options: BenchmarkImportOptions): BenchmarkRecordV2[] | ProblemV1 {
  const object = objectValue(input);
  const results = arrayValue(object?.results);
  if (results === undefined || results.length === 0)
    return problem(
      "invalid-hyperfine",
      "The input is not a Hyperfine JSON result with a non-empty results array.",
      "Export Hyperfine with --export-json and pass that JSON artifact.",
    );
  const records: BenchmarkRecordV2[] = [];
  for (const [index, value] of results.entries()) {
    const entry = objectValue(value);
    const samples = finiteArray(entry?.times);
    const mean = finiteNumber(entry?.mean);
    if (entry === undefined || typeof entry.command !== "string" || (samples === undefined && mean === undefined))
      continue;
    const normalized =
      samples === undefined ? [mean === undefined ? 0 : mean * 1000] : samples.map((sample) => sample * 1000);
    records.push(
      makeRecord(options, entry.command, normalized, "s", {
        index,
        ...(samples === undefined ? {summaryOnly: true} : {}),
      }),
    );
  }
  return records.length === 0
    ? problem(
        "invalid-hyperfine",
        "No usable Hyperfine benchmark result was found.",
        "Each result needs a command and times or mean in seconds.",
      )
    : records;
}

function importPyperf(input: unknown, options: BenchmarkImportOptions): BenchmarkRecordV2[] | ProblemV1 {
  const object = objectValue(input);
  const benchmarks = arrayValue(object?.benchmarks);
  if (benchmarks === undefined || benchmarks.length === 0)
    return problem(
      "invalid-pyperf",
      "The input is not a pyperf JSON result with a non-empty benchmarks array.",
      "Export the benchmark with pyperf JSON output and pass that artifact.",
    );
  const records: BenchmarkRecordV2[] = [];
  for (const [index, value] of benchmarks.entries()) {
    const entry = objectValue(value);
    if (entry === undefined || typeof entry.name !== "string") continue;
    const runs = arrayValue(entry.runs) ?? [];
    const samples: number[] = [];
    for (const run of runs) {
      const runObject = objectValue(run);
      if (runObject === undefined || !("values" in runObject)) continue;
      const values = finiteArray(runObject.values);
      if (values === undefined)
        return problem(
          "invalid-pyperf",
          `pyperf benchmark ${entry.name} contains a run with malformed measured values.`,
          "Regenerate the artifact so every values field is an array of finite numbers.",
        );
      for (const sample of values) samples.push(sample * 1000);
    }
    const fallback = finiteNumber(entry.mean);
    const normalized = samples.length > 0 ? samples : fallback === undefined ? [] : [fallback * 1000];
    if (normalized.length > 0)
      records.push(
        makeRecord(options, entry.name, normalized, "s", {index, ...(samples.length === 0 ? {summaryOnly: true} : {})}),
      );
  }
  return records.length === 0
    ? problem(
        "invalid-pyperf",
        "No usable pyperf benchmark values were found.",
        "Each benchmark needs run values or a mean expressed in seconds.",
      )
    : records;
}

function importGoogleBenchmark(input: unknown, options: BenchmarkImportOptions): BenchmarkRecordV2[] | ProblemV1 {
  const object = objectValue(input);
  const benchmarks = arrayValue(object?.benchmarks);
  if (benchmarks === undefined || benchmarks.length === 0)
    return problem(
      "invalid-google-benchmark",
      "The input is not Google Benchmark JSON with a non-empty benchmarks array.",
      "Export Google Benchmark with --benchmark_format=json.",
    );
  type GoogleBenchmarkGroup = {
    readonly name: string;
    readonly sourceUnit: string;
    readonly firstIndex: number;
    readonly samplesMs: number[];
    readonly aggregateNames: Set<string>;
  };
  const groups = new Map<string, GoogleBenchmarkGroup>();
  const aggregateNames = new Map<string, Set<string>>();
  for (const [index, value] of benchmarks.entries()) {
    const entry = objectValue(value);
    const realTime = finiteNumber(entry?.real_time);
    if (
      entry === undefined ||
      typeof entry.name !== "string" ||
      realTime === undefined ||
      typeof entry.time_unit !== "string"
    )
      continue;
    const unit = entry.time_unit;
    const runType = typeof entry.run_type === "string" ? entry.run_type : "iteration";
    const aggregateName = typeof entry.aggregate_name === "string" ? entry.aggregate_name : undefined;
    const name = googleBenchmarkRunName(entry.name, entry.run_name, runType, aggregateName);
    if (runType === "aggregate") {
      const names = aggregateNames.get(name) ?? new Set<string>();
      names.add(aggregateName ?? entry.name);
      aggregateNames.set(name, names);
      continue;
    }
    const convertedRealTime = convertToMilliseconds(realTime, unit);
    if (convertedRealTime === undefined)
      return problem(
        "unsupported-google-benchmark-time-unit",
        `Google Benchmark time unit ${unit} cannot be normalized as milliseconds.`,
        "Use ns, us, ms, or s time units in the JSON export.",
      );
    const samples = (finiteArray(entry.repetitions_data) ?? []).map((sample) => convertToMilliseconds(sample, unit));
    if (samples.some((sample) => sample === undefined))
      return problem(
        "unsupported-google-benchmark-time-unit",
        `Google Benchmark time unit ${unit} cannot be normalized as milliseconds.`,
        "Use ns, us, ms, or s time units in the JSON export.",
      );
    const normalized =
      samples.length > 0 ? samples.filter((sample): sample is number => sample !== undefined) : [convertedRealTime];
    const existing = groups.get(name);
    if (existing !== undefined && existing.sourceUnit !== unit)
      return problem(
        "inconsistent-google-benchmark-time-unit",
        `Google Benchmark repetitions for ${name} use multiple time units.`,
        "Regenerate the benchmark so every repetition of one logical run uses the same time unit.",
      );
    const group = existing ?? {
      name,
      sourceUnit: unit,
      firstIndex: index,
      samplesMs: [],
      aggregateNames: new Set<string>(),
    };
    group.samplesMs.push(...normalized);
    groups.set(name, group);
  }
  for (const [name, names] of aggregateNames) {
    const group = groups.get(name);
    if (group !== undefined) for (const aggregateName of names) group.aggregateNames.add(aggregateName);
  }
  const records = [...groups.values()]
    .sort((left, right) => left.firstIndex - right.firstIndex)
    .map((group) =>
      makeRecord(options, group.name, group.samplesMs, group.sourceUnit, {
        index: group.firstIndex,
        runType: "iteration",
        repetitions: group.samplesMs.length,
        aggregateCount: group.aggregateNames.size,
        ...(group.aggregateNames.size === 0 ? {} : {aggregateNames: [...group.aggregateNames].sort().join(",")}),
      }),
    );
  return records.length === 0
    ? problem(
        "invalid-google-benchmark",
        "No raw Google Benchmark iteration records were found.",
        "Provide iteration rows with name, real_time, and time_unit; aggregate rows alone are summaries, not samples.",
      )
    : records;
}

function googleBenchmarkRunName(
  name: string,
  runName: unknown,
  runType: string,
  aggregateName: string | undefined,
): string {
  if (typeof runName === "string" && runName.length > 0) return runName;
  if (runType !== "aggregate" || aggregateName === undefined) return name;
  const suffix = `_${aggregateName}`;
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
}

function importCriterion(input: unknown, options: BenchmarkImportOptions): BenchmarkRecordV2[] | ProblemV1 {
  const object = objectValue(input);
  const mean = finiteNumber(objectValue(object?.mean)?.point_estimate);
  const median = finiteNumber(objectValue(object?.median)?.point_estimate);
  const observed = mean ?? median;
  if (observed === undefined)
    return problem(
      "invalid-criterion",
      "The input is not a Criterion estimates JSON artifact.",
      "Pass a Criterion estimates.json file containing mean or median point_estimate values.",
    );
  const record = makeRecord(options, "criterion", [observed / 1_000_000], "ns", {summaryOnly: true});
  return [
    {
      ...record,
      medianMs: (median ?? observed) / 1_000_000,
      meanMs: mean === undefined ? observed / 1_000_000 : mean / 1_000_000,
    },
  ];
}

function importJmh(input: unknown, options: BenchmarkImportOptions): BenchmarkRecordV2[] | ProblemV1 {
  const entries = arrayValue(input);
  if (entries === undefined || entries.length === 0)
    return problem(
      "invalid-jmh",
      "The input is not a JMH JSON array with benchmark records.",
      "Export JMH using its JSON result format.",
    );
  const records: BenchmarkRecordV2[] = [];
  for (const [index, value] of entries.entries()) {
    const entry = objectValue(value);
    const metric = objectValue(entry?.primaryMetric);
    if (
      entry === undefined ||
      typeof entry.benchmark !== "string" ||
      metric === undefined ||
      typeof metric.scoreUnit !== "string"
    )
      return problem(
        "invalid-jmh",
        `JMH record ${index} lacks a benchmark name or primary metric unit.`,
        "Export complete JMH primary metrics.",
      );
    const rawData: number[] = [];
    if (metric.rawData !== undefined) {
      const groups = arrayValue(metric.rawData);
      if (groups === undefined)
        return problem(
          "invalid-jmh",
          `JMH benchmark ${entry.benchmark} contains malformed raw data.`,
          "Regenerate the artifact so rawData is an array of numeric arrays.",
        );
      for (const group of groups) {
        const values = finiteArray(group);
        if (values === undefined)
          return problem(
            "invalid-jmh",
            `JMH benchmark ${entry.benchmark} contains a malformed raw-data group.`,
            "Regenerate the artifact so every rawData group is an array of finite numbers.",
          );
        for (const sample of values) rawData.push(sample);
      }
    }
    const score = finiteNumber(metric.score);
    const unit = metric.scoreUnit;
    const declaredMode = typeof entry.mode === "string" ? entry.mode : undefined;
    const throughputUnit = /^ops\/(s|sec|ms|us|µs|ns|min)$/i.test(unit);
    const mode = declaredMode ?? (throughputUnit ? "thrpt" : "unknown");
    const summaryOnly = rawData.length === 0;
    if (summaryOnly) {
      if (score === undefined)
        return problem(
          "invalid-jmh",
          `JMH benchmark ${entry.benchmark} has no measurements.`,
          "Provide a finite score or nonempty rawData.",
        );
      rawData.push(score);
    }
    const convert = mode === "thrpt" ? convertThroughputToMilliseconds : convertToMilliseconds;
    const samplesMs: number[] = [];
    for (const sample of rawData) {
      const normalized = convert(sample, unit);
      if (normalized === undefined)
        return problem(
          "unsupported-jmh-time-unit",
          `JMH unit ${unit} cannot be normalized as milliseconds per operation.`,
          "Use a supported time-per-operation unit or positive ops/s, ops/ms, ops/us, ops/ns, or ops/min throughput.",
        );
      samplesMs.push(normalized);
    }
    records.push(
      makeRecord(options, entry.benchmark, samplesMs, unit, {index, mode, ...(summaryOnly ? {summaryOnly: true} : {})}),
    );
  }
  return records;
}

function makeRecord(
  options: BenchmarkImportOptions,
  name: string,
  samplesMs: number[],
  sourceUnit: string,
  metadata: Record<string, string | number | boolean>,
): BenchmarkRecordV2 {
  const sorted = [...samplesMs].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const medianMs =
    sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[middle] ?? 0);
  const meanMs = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  const digest = createHash("sha256")
    .update(
      stableJson({
        tool: options.tool,
        name,
        samplesMs,
        sourceUnit,
        rawArtifact: options.rawArtifact,
        rawArtifactDigest: options.rawArtifactDigest,
        metadata,
      }),
    )
    .digest("hex");
  return {
    schemaVersion: "smokinggun.benchmark-record.v2",
    id: `bench_${digest.slice(0, 16)}`,
    tool: options.tool,
    name,
    samplesMs,
    medianMs,
    meanMs,
    sourceUnit,
    ...(options.rawArtifact === undefined ? {} : {rawArtifact: options.rawArtifact}),
    ...(options.rawArtifactDigest === undefined ? {} : {rawArtifactDigest: options.rawArtifactDigest}),
    metadata,
  };
}

function convertToMilliseconds(value: number, unit: string): number | undefined {
  const normalized = unit.toLowerCase();
  if (normalized === "ms" || normalized === "milliseconds" || normalized === "ms/op") return value;
  if (normalized === "ns" || normalized === "nanoseconds" || normalized === "ns/op") return value / 1_000_000;
  if (normalized === "us" || normalized === "µs" || normalized === "microseconds" || normalized === "us/op")
    return value / 1_000;
  if (normalized === "s" || normalized === "seconds" || normalized === "s/op") return value * 1000;
  return undefined;
}

function convertThroughputToMilliseconds(value: number, unit: string): number | undefined {
  if (value <= 0) return undefined;
  const normalized = unit.toLowerCase();
  if (normalized === "ops/s" || normalized === "ops/sec") return 1000 / value;
  if (normalized === "ops/ms") return 1 / value;
  if (normalized === "ops/us" || normalized === "ops/µs") return 1 / (value * 1000);
  if (normalized === "ops/ns") return 1 / (value * 1_000_000);
  if (normalized === "ops/min") return 60_000 / value;
  return undefined;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  const result = z.record(z.string(), z.unknown()).safeParse(value);
  return result.success ? result.data : undefined;
}

function arrayValue(value: unknown): ReadonlyArray<unknown> | undefined {
  return Array.isArray(value) ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function finiteArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const numbers = value.filter((entry): entry is number => finiteNumber(entry) !== undefined);
  return numbers.length === value.length ? numbers : undefined;
}

function problem(code: string, message: string, recovery: string): ProblemV1 {
  return {schemaVersion: "smokinggun.problem.v1", code, message, recovery};
}
