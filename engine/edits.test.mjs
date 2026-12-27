import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {Session} from "./incremental.mjs";
const {scanWithTreeSitter} = await import(process.env.ORACLE ?? "../dist/scanners/tree-sitter-structural.js");

test("seeded edit sequences agree with clean scans through cycles and file replacement", async () => {
  const names = ["a.js", "b.js", "c.js", "d.js", "e.js"];
  const change = fc.record({
    path: fc.constantFrom(...names),
    deps: fc.uniqueArray(fc.constantFrom(...names), {maxLength: 3}),
    text: fc.constantFrom(
      null,
      "",
      "if (",
      "while (ok) refs.find(f);",
      "xs.filter(v => ys.includes(v));",
      "for (const x of xs) refs.sort();",
    ),
  });
  await fc.assert(
    fc.asyncProperty(fc.array(change, {minLength: 3, maxLength: 8}), async (changes) => {
      const files = new Map();
      const session = new Session();
      try {
        for (const {path, deps, text} of changes) {
          if (text === null) files.delete(path);
          else files.set(path, {path, source: deps.map((dep) => 'import "./' + dep + '";\n').join("") + text});
          const input = [...files.values()].reverse();
          const {results} = await session.update(input, {workers: 2});
          for (const [i, f] of input.entries())
            assert.deepEqual(results[i], await scanWithTreeSitter(f.path, f.source));
        }
      } finally {
        session.close();
      }
    }),
    {seed: 15031, numRuns: 24},
  );
});
