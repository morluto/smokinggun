import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {expect, it} from "vitest";
import {scanTypeScript} from "./scanners/typescript-semantic.js";
import {parseWithTreeSitter} from "./parsers/tree-sitter-runtime.js";
import {scanWithTreeSitter} from "./scanners/tree-sitter-structural.js";
import {scanPythonSemantic} from "./scanners/python-semantic.js";
import {z} from "zod";

const corpus = resolve("fixtures/corpus");

it("matches structural and semantic labels for each corpus fixture", async () => {
  const cases = z
    .array(
      z.strictObject({
        language: z.string().min(1),
        path: z.string().min(1),
        expectedStructural: z.array(z.string()),
        expectedSemantic: z.array(z.string()),
      }),
    )
    .parse(JSON.parse(await readFile(resolve(corpus, "labels.json"), "utf8")));
  const typescript = await scanTypeScript(
    corpus,
    cases.map(({path}) => resolve(corpus, path)),
  );
  expect(typescript.state).toBe("complete");
  for (const {path, language, expectedStructural, expectedSemantic} of cases) {
    const source = await readFile(resolve(corpus, path), "utf8");
    const structural = await scanWithTreeSitter(path, source);
    expect(structural.coverage.status, path).toBe("complete");
    const semantic = typescript.findings.filter((finding) => finding.location.path === path);
    if (language === "python") semantic.push(...(await scanPythonSemantic(path, source)).findings);
    expect(new Set(structural.findings.map((finding) => finding.ruleId)), path).toEqual(new Set(expectedStructural));
    expect(new Set(semantic.map((finding) => finding.ruleId)), path).toEqual(new Set(expectedSemantic));
  }
}, 60_000);

it("records complete parse coverage for every shipped grammar fixture", async () => {
  const fixtures = [
    "c/canonical.c",
    "c/positive.c",
    "cpp/canonical.cpp",
    "cpp/positive.cpp",
    "csharp/Canonical.cs",
    "csharp/Positive.cs",
    "go/canonical.go",
    "go/positive.go",
    "java/Canonical.java",
    "java/Positive.java",
    "javascript/comments-and-strings.js",
    "javascript/positive.js",
    "kotlin/Canonical.kt",
    "kotlin/Positive.kt",
    "php/canonical.php",
    "php/positive.php",
    "python/membership-in-loop.py",
    "ruby/canonical.rb",
    "ruby/positive.rb",
    "rust/canonical.rs",
    "rust/positive.rs",
    "swift/canonical.swift",
    "swift/Positive.swift",
    "typescript/negative.ts",
    "typescript/nested-scan.ts",
    "typescript/positive.ts",
  ];
  for (const path of fixtures) {
    const result = await parseWithTreeSitter(path, await readFile(resolve(corpus, path), "utf8"));
    expect(result.status, path).toBe("complete");
  }
});
