import {expect, it} from "vitest";
import {isAuxiliarySourcePath, isTestSourcePath} from "./profile.js";

it.each([
  "foo.test.ts",
  "foo_spec.rb",
  "foo_test.go",
  "test_foo.py",
  "TestFoo.java",
  "FooTests.cs",
  "CacheTestCase.java",
  "conftest.py",
])("includes %s in the test inventory and excludes it from runtime scans", (path) => {
  expect(isTestSourcePath(path)).toBe(true);
  expect(isAuxiliarySourcePath(path)).toBe(true);
});

it.each(["contest.ts", "latest.ts", "src/contest.ts", "testing.ts", "special.py", "specification.go"])(
  'keeps "%s" in runtime scans and out of the test inventory',
  (path) => {
    expect(isAuxiliarySourcePath(path)).toBe(false);
    expect(isTestSourcePath(path)).toBe(false);
  },
);

it("excludes documentation from both runtime scans and the test inventory", () => {
  expect(isAuxiliarySourcePath("docs/guide.ts")).toBe(true);
  expect(isTestSourcePath("docs/guide.ts")).toBe(false);
});
