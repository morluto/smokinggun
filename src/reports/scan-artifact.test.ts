import {expect, it} from "vitest";
import type {ScanReportV2} from "../protocol/index.js";
import {encodeScanArtifact} from "./scan-artifact.js";

const report: ScanReportV2 = {
  schemaVersion: "smokinggun.scan-report.v2",
  tool: {name: "smokinggun", version: "3.0.0"},
  repository: {root: ".", revision: null, dirty: false},
  sourceDigest: "a".repeat(64),
  configDigest: "b".repeat(64),
  findings: [],
  coverage: [],
  diagnostics: [],
  timings: {startedAt: "2026-08-12T00:00:00.000Z", durationMs: 1},
  assumptions: [],
  filesModified: [],
  rawArtifacts: [],
};

it("canonically binds equivalent report objects to the same exact bytes", () => {
  const {schemaVersion, repository, ...rest} = report;
  const reordered = {
    ...rest,
    repository: {dirty: repository.dirty, revision: repository.revision, root: repository.root},
    schemaVersion,
  };
  const encoded = encodeScanArtifact(report);
  expect(encodeScanArtifact(reordered)).toEqual(encoded);
  const text = Buffer.from(encoded.bytes).toString("utf8");
  expect(JSON.parse(text)).toEqual(report);
  expect(text.endsWith("\n")).toBe(true);
});
