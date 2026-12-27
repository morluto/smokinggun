import {createHash} from "node:crypto";
import type {FindingV2, LocationV1} from "../protocol/index.js";

export const scannerId = "smokinggun.structural";
export const scannerVersion = "1.0.0";

const languageByExtension: Readonly<Record<string, string>> = {
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".cs": "csharp",
  ".go": "go",
  ".java": "java",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".kt": "kotlin",
  ".php": "php",
  ".py": "python",
  ".rb": "ruby",
  ".rs": "rust",
  ".swift": "swift",
  ".ts": "typescript",
  ".tsx": "typescript",
};

export function isSupportedExtension(extension: string): boolean {
  return sourceLanguageForExtension(extension) !== undefined;
}

/** Return the scanner language associated with one source extension. */
export function sourceLanguageForExtension(extension: string): string | undefined {
  return languageByExtension[extension.toLowerCase()];
}

export function makeFinding(
  path: string,
  line: number,
  ruleId: string,
  severity: FindingV2["severity"],
  message: string,
  suggestion: string,
  assumptions: ReadonlyArray<string>,
): FindingV2 {
  const id = `sg_${createHash("sha256").update(`${path}\0${line}\0${ruleId}\0${message}`).digest("hex").slice(0, 16)}`;
  const location: LocationV1 = {path, startLine: line, startColumn: 0, endLine: line, endColumn: 1};
  return {
    schemaVersion: "smokinggun.finding.v2",
    id,
    scanner: scannerId,
    scannerVersion,
    ruleId,
    language: sourceLanguageForExtension(extensionOf(path)) ?? "unknown",
    kind: ruleId,
    claimClass: "theoretical-estimate",
    severity,
    confidence: "candidate",
    status: "unvalidated",
    relatedFindings: [],
    message,
    suggestion,
    location,
    assumptions: [...assumptions],
    evidence: [`${scannerId}:${ruleId}`],
    complexity:
      ruleId === "sort-in-loop"
        ? {current: "O(n log n) per iteration", expected: "one sort or ordered lookup"}
        : {current: "repeated iteration", expected: "indexed or batched access"},
  };
}

function extensionOf(path: string): string {
  const index = path.lastIndexOf(".");
  return index < 0 ? "" : path.slice(index).toLowerCase();
}

/** Both structural engines share the wire representation and stable IDs. */
export function structuralFinding(
  path: string,
  line: number,
  rule: "nested-or-callback-loop" | "sort-in-loop" | "repeated-scan" | "membership-in-loop",
): FindingV2 {
  switch (rule) {
    case "nested-or-callback-loop":
      return makeFinding(
        path,
        line,
        "nested-or-callback-loop",
        "medium",
        "Tree-sitter found an iterative region inside another iterative region.",
        "Check whether indexing, grouping, batching, or a single-pass algorithm can remove repeated scans.",
        ["input bounds, runtime frequency, and dependency between the iterations are unknown"],
      );
    case "sort-in-loop":
      return makeFinding(
        path,
        line,
        "sort-in-loop",
        "high",
        "Tree-sitter found sorting inside iterative code.",
        "Move sorting out of the loop or use a heap/binary-search strategy if intermediate order is needed.",
        ["sort cost depends on collection size"],
      );
    case "repeated-scan":
      return makeFinding(
        path,
        line,
        "repeated-scan",
        "medium",
        "Tree-sitter found a collection transform inside iterative code.",
        "Consider precomputing an index/grouping or combining passes.",
        ["the transform may traverse a collection once per enclosing iteration"],
      );
    case "membership-in-loop":
      return makeFinding(
        path,
        line,
        "membership-in-loop",
        "medium",
        "Tree-sitter found a membership or search operation inside iterative code.",
        "Consider a Set/Map or precomputed lookup if equality and ordering semantics allow it.",
        ["the right-hand collection type and size are unknown"],
      );
  }
}
