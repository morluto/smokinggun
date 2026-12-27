import test from "node:test";
import assert from "node:assert/strict";
import {Session} from "./incremental.mjs";
import {scanWithTreeSitter} from "../dist/scanners/tree-sitter-structural.js";
import {scanPythonSemantic} from "../dist/scanners/python-semantic.js";

test("one leaf edit does not reparse its 2,096 importers", async (t) => {
  const session = new Session();
  t.after(() => session.close?.());
  const files = Array.from({length: 2096}, (_, i) => ({path: i + ".js", source: 'import "./leaf.js";'}));
  files.push({path: "leaf.js", source: "let x=1"});
  await session.update(files);
  files.at(-1).source = "let x=2";
  const update = await session.update(files);
  assert.deepEqual(update.rescanned, ["leaf.js"]);
});

test("persistent edits transfer only changed UTF-8 bytes and recover from partial parses", async (t) => {
  const session = new Session();
  t.after(() => session.close?.());
  const path = "x.py";
  const prefix = "# " + "x".repeat(20000) + "\r\n";
  let pid;
  for (const body of [
    "s='😀'",
    "s='😺'",
    "s='😺'\nif (",
    "ys=[]\nfor x in xs:\n    if x not in ys: pass",
    "",
    "ys=set()\nfor x in xs:\n    if x in ys: pass",
  ]) {
    const source = prefix + body;
    const {results, stats, python} = await session.update([{path, source}], {workers: 1});
    assert.deepEqual(results[0], await scanWithTreeSitter(path, source));
    assert.deepEqual(python.get(path), await scanPythonSemantic(path, source));
    assert.equal(stats.parses, 1);
    if (pid) {
      assert.equal(stats.pids[0], pid);
      assert.equal(stats.incremental, 1);
      assert(stats.payloadBytes < 100);
    }
    pid = stats.pids[0];
  }
});

test("a repeated call through an import and mutual recursion reaches a scan, then disappears", async (t) => {
  const session = new Session();
  t.after(() => session.close?.());
  const files = [
    {path: "a.ts", source: 'import {lookup as go} from "./b"; for(const x of xs) go(x);'},
    {
      path: "b.ts",
      source:
        "export function lookup(x){ return inner(x); } function inner(x){if(x) return lookup(x-1); return refs.find(f); }",
    },
    {path: "unrelated.ts", source: "function lookup(x){ return x; }"},
  ];
  const first = await session.update(files, {calls: true});
  assert.equal(first.hotspots.length, 1);
  assert.deepEqual(
    first.hotspots[0].chain.map((f) => f.name),
    ["lookup", "inner"],
  );
  assert.equal(first.hotspots[0].operation, "find");
  files[1].source = "export function lookup(x){return refs.has(x)}";
  const next = await session.update(files, {calls: true});
  assert.deepEqual(next.rescanned, ["b.ts"]);
  assert.equal(next.stats.graphTransfers, 1);
  assert.equal(next.stats.graphBytes, Buffer.byteLength(files[1].source));
  assert.deepEqual(next.hotspots, []);
});

test("explicit JS module specifiers resolve against TypeScript snapshots in both formats", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const files = ["m", "c"].flatMap((kind) => [
    {path: `use.${kind}ts`, source: `import {lookup} from "./lib.${kind}js"; for (const x of xs) lookup(x);`},
    {path: `lib.${kind}ts`, source: "export function lookup(x: number){return refs.includes(x)}"},
  ]);
  const {hotspots} = await session.update(files, {calls: true});
  assert.deepEqual(hotspots.map((h) => h.chain[0].path).sort(), ["lib.cts", "lib.mts"]);
});

test("Python membership is evaluated before rebinding and scoped to flow blocks", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = [
    "long_identifier_abcdefghijklmnopqrstuvwxyz_中文 = []",
    "ids = set()",
    "for x in xs:",
    "    if x in ids: pass",
    "    if x not in long_identifier_abcdefghijklmnopqrstuvwxyz_中文: pass",
    "    ids = [x in ids]",
    "    if x in ids: pass",
    "    if x:",
    "        ids = {}",
    "        if x in ids: pass",
    "    if x in ids not in unknown: pass",
    "    ids, y = pair",
    "    if x in ids: pass",
    "    def inner():",
    "        ids = dict()",
    "        if x in ids: pass",
    "    if x in ids: pass",
    "for x in xs:",
    "    if x in ids: pass",
  ].join("\n");
  const path = "scope.py";
  const {python, stats} = await session.update([{path, source}]);
  assert.equal(stats.parses, 1);
  assert.deepEqual(python.get(path), await scanPythonSemantic(path, source));
  assert.deepEqual(
    python.get(path).findings.map((f) => f.location.startLine),
    [5, 7, 11, 11, 13, 17],
  );
});

test("Python repeats comprehension work, excludes setup, and defers callable bodies", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const path = "regions.py";
  const source = [
    "keys = set()",
    "seq = []",
    "[x in seq for x in sorted(rows) if x in keys]",
    "{x: sorted(x) for x in rows if x in seq}",
    "{v for row in rows for v in sorted(row) if v not in seq}",
    "(x in seq for x in sorted(rows))",
    "[x in keys for (keys, x) in pairs]",
    "for row in rows:",
    "    def later(arg=sorted(row)):",
    "        return sorted(row), row in seq",
    "    fn = lambda x=sorted(row): x in seq",
    "    out = (x for x in sorted(row))",
    "    out = [x in keys for keys in (seq if row in keys else rows)]",
    "    if row in keys: pass",
    "    ((lambda: sorted(row)))()",
    "    (lambda seq: row in seq)(other)",
    "    consume(lambda: sorted(row))",
    "    (lambda: sorted)()",
    "[0 for destinations[x in seq] in rows]",
    "[None for obj[sorted(xs)[0]] in rows]",
    "for row in rows:",
    "    (lambda: (yield sorted(row)))()",
    "    (lambda: (row in seq, (yield from items)))()",
    "    (lambda: (sorted(row), lambda: (yield row)))()",
    "    (lambda x=sorted(row): (yield x))()",
  ].join("\n");
  const {results, python} = await session.update([{path, source}]);
  const lines = (findings, rule) => findings.filter((f) => !rule || f.ruleId === rule).map((f) => f.location.startLine);
  assert.deepEqual(lines(results[0].findings, "membership-in-loop"), [3, 4, 5, 6, 7, 13, 14, 16, 19]);
  assert.deepEqual(lines(results[0].findings, "sort-in-loop"), [4, 5, 9, 11, 12, 15, 20, 24, 25]);
  assert.deepEqual(lines(results[0].findings, "nested-or-callback-loop"), [5, 13]);
  assert.deepEqual(lines(python.get(path).findings), [3, 4, 5, 6, 7, 13, 16, 19]);
  assert.deepEqual(results[0], await scanWithTreeSitter(path, source));
  assert.deepEqual(python.get(path), await scanPythonSemantic(path, source));
});

test("Python loop targets and parameters shadow indexed collections only inside their bodies", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const path = "bindings.py";
  const source = [
    "keys = set()",
    "def check(keys: list = []):",
    "    return [x in keys for x in xs]",
    "for row in rows:",
    "    def use(*keys, arg=row in keys):",
    "        return any(y in keys for y in row)",
    "    f = lambda keys=row in keys: [x in keys for x in row]",
    "    for keys, y in (pairs if row in keys else []):",
    "        if y in keys: pass",
    "    for obj.keys in row:",
    "        if row in keys: pass",
    "for key in keys:",
    "    keys = set()",
    "else:",
    "    keys = []",
    "    for x in xs:",
    "        if x in keys: pass",
    "    keys = set()",
    "    for x in xs:",
    "        if x in keys: pass",
  ].join("\n");
  const {python} = await session.update([{path, source}]);
  const result = python.get(path);
  assert.deepEqual(
    result.findings.map((f) => [f.location.startLine, f.confidence]),
    [
      [3, "candidate"],
      [6, "candidate"],
      [7, "candidate"],
      [9, "candidate"],
      [17, "type-informed"],
    ],
  );
  assert.deepEqual(result, await scanPythonSemantic(path, source));
});

test("Python scopes nested in a class read past its bindings, while its own body and setup do not", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const path = "classes.py";
  const loop = "for x in rows: x in keys";
  // Each body runs in a class that rebinds a module-level collection.
  for (const [body, outer] of [
    [["r = [x in keys for x in rows]"], true],
    [["r = [y for x in rows for y in (a if x in keys else b)]"], true],
    [["if ready:", "    keys = OWN", "    r = [x for x in rows if x in keys]"], true],
    [["def f(self):", "    " + loop], true],
    [["for x in rows: (lambda: x in keys)()"], true],
    [["class Inner:", "    " + loop], true],
    [[loop], false],
    [["for y in rows: r = [x for x in (a if y in keys else b)]"], false],
    [["for x in rows:", "    def f(self, arg=x in keys): pass"], false],
    [["for x in rows:", "    class Inner(make(x in keys)): pass"], false],
  ]) {
    for (const [module, own] of [
      ["[]", "set()"],
      ["set()", "[]"],
    ]) {
      const lines = ["keys = " + module, "class C:", "    keys = " + own, ...body.map((line) => "    " + line)];
      const source = lines.join("\n").replace("OWN", own);
      const {python} = await session.update([{path, source}]);
      const linear = (outer ? module : own) === "[]";
      assert.deepEqual(
        python.get(path).findings.map((f) => f.confidence),
        linear ? ["type-informed"] : [],
        source,
      );
      assert.deepEqual(python.get(path), await scanPythonSemantic(path, source));
    }
  }
});

test("Python call witnesses respect comprehension scope and eager evaluation", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const path = "links.py";
  const source = [
    "def find(x): return x in values",
    "def collect(xs): return [v for v in xs]",
    "[find(x) for x in xs]",
    "[x for x in find(xs)]",
    "[x for x in xs if find(x)]",
    "[find(x) for find, x in pairs]",
    "[y for x in xs for y in find(x)]",
    "pending = (find(x) for x in xs)",
    "for x in xs: collect(x)",
    "for x in xs: (find(y) for y in find(xs))",
    "pending = ([find(i) for i in find(xs)] for x in xs)",
    "class Index:",
    "    def search(self, x): return x in values",
    "    def use(self, xs):",
    "        return [self.search(x) for x in xs]",
    "    def shadow(self, xs):",
    "        return [self.search(x) for self, x in xs]",
    "pending = (None for obj[find(0)] in rows)",
    "[None for obj[find(0)] in rows]",
    "for x in xs: [find(x) for find in find(xs)]",
  ].join("\n");
  const {hotspots} = await session.update([{path, source}], {calls: true});
  assert.deepEqual(
    hotspots.map((h) => [h.call.line, h.chain[0].name]),
    [
      [3, "find"],
      [5, "find"],
      [7, "find"],
      [9, "collect"],
      [10, "find"],
      [15, "search"],
      [19, "find"],
      [20, "find"],
    ],
  );
  assert.equal(hotspots.at(-1).call.column, source.split("\n").at(-1).lastIndexOf("find") + 1);
  const changed = [{path, source: source.replace("[find(x) for x in xs]", "[find(x) for find in xs]")}];
  const edited = await session.update(changed, {calls: true});
  assert.equal(
    edited.hotspots.some((h) => h.call.line === 3),
    false,
  );
});

test("Python class comprehensions call module functions behind same-named methods", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = [
    "def find(x): return x in values",
    "class Index:",
    "    def find(self): pass",
    "    eager = [find(x) for x in xs]",
    "    for x in xs: first = [y for y in find(x)]",
    "    for x in xs: find(x)",
  ].join("\n");
  const {hotspots} = await session.update([{path: "index.py", source}], {calls: true});
  assert.deepEqual(
    hotspots.map((h) => h.call.line),
    [4],
  );
});

test("Python comprehension targets can overwrite instance methods", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const path = "dispatch.py";
  for (const [target, expected, setup = ""] of [
    ["self.search", 0],
    ["x, (self.search, y)", 0],
    ["x in rows for self.search", 0],
    ["self.handlers[x]", 1],
    ["self.other", 1],
    ["x", 1, "[None for self, self.search in pairs]"],
    ["x", 1, "[None for self.search, self in pairs]"],
    ["x", 1, "[None for (self.search, y), *self in pairs]"],
    ["x", 1, "[None for self.search in funcs for self in rows]"],
    ["x", 0, "[None for self.search, y in pairs]"],
    ["x", 1, "(None for self.search in funcs)"],
  ]) {
    const source = [
      "class Index:",
      "    def search(self, x): return x in values",
      "    def use(self, funcs):",
      "        " + setup,
      "        return [self.search(0) for " + target + " in funcs]",
    ].join("\n");
    const {hotspots} = await session.update([{path, source}], {calls: true});
    assert.equal(hotspots.length, expected, target);
  }
});

test("call analysis respects lexical shadowing, loop setup, callbacks and indexed lookups", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = [
    "const walk = (x) => refs.includes(x);",
    "function indexed(x){ return index.has(x); }",
    "for (const item of walk(xs)) indexed(item);",
    "for (const item of items) { const walk = indexed; walk(item); }",
    "for (const x of xs) { const later = () => walk(x); }",
    "items.forEach(x => walk(x));",
    "function recurse() {recurse()}",
    "while(active) recurse();",
    "for (const x of xs) unknown(x);",
  ].join("\n");
  const {hotspots, callCoverage} = await session.update([{path: "check.ts", source}], {calls: true});
  assert.deepEqual(
    hotspots.map((h) => [h.call.line, h.operation]),
    [[6, "includes"]],
  );
  assert(callCoverage.unresolved > 0);
});

test("eviction, failed batches and cancellation cannot corrupt a retained source", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const run = (files) => session.update(files, {workers: 1});
  const file = {path: "keep.js", source: "rows.map(x=>ys.includes(x))"};
  await run([file]);
  const other = Array.from({length: 18}, (_, i) => ({path: "x" + i + ".ts", source: "let a=0"}));
  await run([file, ...other]);
  const edited = {...file, source: "for(const x of xs) ys.sort()"};
  const after = await run([edited, ...other]);
  assert.equal(after.stats.incremental, 0);
  assert.deepEqual(after.results[0], await scanWithTreeSitter(edited.path, edited.source));
  await assert.rejects(run([file, {path: "bad.xyz", source: ""}]), /Unsupported/);
  assert.equal((await run([edited])).stats.parses, 0);
  const controller = new AbortController();
  const pending = session.update([file], {signal: controller.signal});
  controller.abort();
  await assert.rejects(pending);
  assert.deepEqual((await run([file])).results[0], await scanWithTreeSitter(file.path, file.source));
});

test("shared Python and Python-only repository reports preserve diagnostics and policy results", async (t) => {
  const {mkdtemp, writeFile, rm} = await import("node:fs/promises");
  const {tmpdir} = await import("node:os");
  const {join} = await import("node:path");
  const {scanNative} = await import("./repository.mjs");
  const {scanRepository} = await import("../dist/scan/repository.js");
  const {parseScannerSelection, entireScanRoot} = await import("../dist/scan/selection.js");
  const root = await mkdtemp(join(tmpdir(), "blood-py-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  await writeFile(join(root, "check.py"), "keys=[]\nfor x in xs:\n    if x not in keys: pass\n");
  await writeFile(join(root, "bad.py"), "if (");
  await writeFile(join(root, "other.ts"), "xs.map(x=>ys.find(f));");
  for (const selection of [["structural", "python"], ["python"]]) {
    const options = {
      selection: parseScannerSelection(selection),
      scope: entireScanRoot(),
      configDigest: "d".repeat(64),
    };
    const expected = await scanRepository(root, options);
    const actual = await scanNative(root, options);
    assert(expected.policyFindings.some((f) => f.scanner === "smokinggun.python-semantic"));
    delete expected.report.timings;
    delete actual.report.timings;
    assert.deepEqual(actual, expected);
  }
});

test("native traversal follows current callback, generator and declaration evaluation rules", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  for (const [path, source] of [
    [
      "x.ts",
      `rows.map((x=>refs.includes(x)) as Handler);
 for(const x of rows){
 (()=>refs.sort()).call(null);
 (function*(y=refs.includes(x)){
 refs.sort();
 })();
 class C {
 @decorate(refs.sort())
 method(@decorate(refs.includes(x)) x=refs.sort()) {}
 [refs.sort().join()](){}
 }
 }`,
    ],
    [
      "x.cs",
      "class C { void M(){ foreach(var x in rows){ Enumerable.Contains<Item>(rows,x); Factory.Create<Sort>(); } } }",
    ],
  ]) {
    const {results} = await session.update([{path, source}]);
    assert.deepEqual(results[0], await scanWithTreeSitter(path, source));
  }
});

test("method candidates exclude unknown keys and cheap implementations", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = `class A { walk(){ return rows.includes(x) } }
 class B { walk(){ return false } }
 const obj = {find(){return false}, lookup(){return new A().walk()}};
 function cheap(){return obj.find()}
 declare const u: A|B, k: string;
 while(active){
 obj.lookup();
 new A()["walk"]();
 cheap();
 u.walk();
 obj[k]();
 }`;
  const {hotspots} = await session.update([{path: "x.ts", source}], {calls: true});
  assert.deepEqual(
    hotspots.map((h) => [h.call.line, h.chain.map((c) => c.name)]),
    [
      [7, ["lookup", "walk"]],
      [8, ["walk"]],
      [10, ["walk"]],
    ],
  );
});

test("Python calls use shared trees, respect shadowing, and invalidate on import removal", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const files = [
    {
      path: "pkg/a.py",
      source: `from .b import walk as lookup
def go(x): return lookup(x)
def shadow(lookup):
    for x in xs: lookup(x)
for x in go(xs):
    go(x)
else: go(xs)
`,
    },
    {path: "pkg/b.py", source: "def walk(x):\n    for y in refs: pass\n"},
  ];
  const first = await session.update(files, {calls: true});
  assert.equal(first.stats.parses, 2);
  assert.deepEqual(
    first.hotspots.map((h) => [h.call.line, h.chain.map((c) => c.name)]),
    [[6, ["go", "walk"]]],
  );
  const original = files[1].source;
  for (const source of ["def walk(x): pass", "def walk(", original]) {
    files[1].source = source;
    const edited = await session.update(files, {calls: true});
    assert.equal(edited.stats.graphTransfers, 1);
    assert.deepEqual(edited.hotspots, source === original ? first.hotspots : []);
    assert.deepEqual(edited.callCoverage.skippedSyntax, source === "def walk(" ? ["pkg/b.py"] : []);
  }
  assert.deepEqual((await session.update(files.slice(0, 1), {calls: true})).hotspots, []);
});

test("one large document survives small-file churn", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const file = {path: "big.js", source: "//" + "x".repeat(80000) + "\nlet x=0"};
  const files = [file, ...Array.from({length: 25}, (_, i) => ({path: i + ".js", source: "let x=0"}))];
  await session.update(files, {workers: 1});
  file.source = file.source.slice(0, -1) + "1";
  const {stats, results} = await session.update(files, {workers: 1});
  assert.equal(stats.payloadBytes, 1);
  assert.equal(stats.incremental, 1);
  assert.deepEqual(results[0], await scanWithTreeSitter(file.path, file.source));
});

test("Python evidence distinguishes shadowing and deferred bodies from eager calls", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = `def search(x): return x in rows
def rebound():
    for x in xs: search(x)
    search = other
def lazy():
    for y in rows: yield y
def work():
    while not search(1): pass
    for y in rows:
        label = '😀'; result = search(y)
        lazy()
`;
  const file = {path: "unicode.py", source};
  await session.update([file]);
  const {hotspots} = await session.update([file], {calls: true});
  assert.deepEqual(
    hotspots.map((h) => [h.call.line, h.call.column, h.operation]),
    [
      [8, 15, "membership"],
      [10, source.split("\n")[9].indexOf("search") + 1, "membership"],
    ],
  );
  file.source += "\nsearch = other";
  assert.deepEqual((await session.update([file], {calls: true})).hotspots, []);
  file.source = "def broken(";
  const {callCoverage} = await session.update([file], {calls: true});
  assert.deepEqual(callCoverage.skippedSyntax, [file.path]);
});

test("dispatch tracks distinct implementations, including overrides, without matching by name", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  for (const [path, source] of [
    [
      "x.ts",
      `class Base { lookup(x){return false} }
 class Child extends Base { lookup(x){return rows.includes(x)} }
 class Other { lookup(x){return rows.sort()} }
 function run(obj: Base|Child){for(const x of xs) obj.lookup(x)}`,
    ],
    [
      "x.py",
      `class Base:
    def lookup(self,x): return False
    def run(self):
        for x in xs: self.lookup(x)
class Child(Base):
    def lookup(self,x): return x in rows
class Other:
    def lookup(self,x): return sorted(rows)
`,
    ],
  ]) {
    const {hotspots, callCoverage} = await session.update([{path, source}], {calls: true});
    assert.equal(hotspots.length, 1, path);
    assert.equal(hotspots[0].chain[0].dispatch.candidates, 2);
    assert.equal(hotspots[0].call.line, 4);
    assert.equal(hotspots[0].sink.line, path.endsWith(".py") ? 6 : 2);
    assert.equal(callCoverage.polymorphic, 1);
  }
});

test("three-function graphs agree with exhaustive simple-path reachability in both languages", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const files = [],
    expected = new Map();
  // Every directed graph without self edges, including mutual recursion,
  // with function 2 as the only sink. Enumerate paths independently of BFS.
  for (let mask = 0; mask < 64; mask++) {
    let bit = 0;
    const nodes = [0, 1, 2];
    const edges = nodes.map((i) => nodes.filter((j) => i !== j && mask & (1 << bit++)));
    function shortest(i, seen = []) {
      if (i === 2) return 1;
      if (seen.includes(i)) return Infinity;
      return 1 + Math.min(...edges[i].map((j) => shortest(j, [...seen, i])));
    }
    for (const lang of ["ts", "py"]) {
      const path = mask + "." + lang;
      const source = nodes.map((i) => {
        const body = [
          ...edges[i].map((j) => "f" + j + "()"),
          i === 2 ? (lang === "py" ? "x in rows" : "rows.includes(x)") : "0",
        ].join("; ");
        return lang === "py" ? "def f" + i + "(): " + body : "function f" + i + "(){" + body + "}";
      });
      source.push(lang === "py" ? "for x in xs: f0()" : "for (const x of xs) f0(); export {};");
      files.push({path, source: source.join("\n")});
      if (shortest(0) !== Infinity) expected.set(path, shortest(0));
    }
  }
  const {hotspots} = await session.update(files, {calls: true});
  assert.equal(hotspots.length, expected.size);
  assert.deepEqual(new Map(hotspots.map((h) => [h.call.path, h.chain.length])), expected);
});

test("base-typed dispatch includes visible overrides, respects narrowing and bounds fanout", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = `class Base { walk(){return false} }
 class Child extends Base { walk(){return rows.includes(1)} }
 function run(x: Base){ while(active) x.walk(); }
 while(active) new Base().walk();
 function unknown(x:any){ while(active) x.walk(); }`;
  const run = (source) => session.update([{path: "x.ts", source}], {calls: true});
  const {hotspots} = await run(source);
  assert.deepEqual(
    hotspots.map((h) => h.call.line),
    [3],
  );
  assert.equal(hotspots[0].chain[0].dispatch.candidates, 2);
  assert.deepEqual(
    (await run(source + Array.from({length: 16}, (_, i) => "class More" + i + " extends Base {}").join("\n"))).hotspots,
    [],
  );
});

test("instance writes, custom attribute access and nested bindings prevent speculative Python links", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = `class A:
    def walk(self): return sorted(rows)
    def run(self):
        self.walk = other
        for x in xs: self.walk()
class B:
    def __getattribute__(self,n): return other
    def walk(self): return sorted(rows)
    def run(self):
        for x in xs: self.walk()
def walk(): return sorted(rows)
def outer(walk):
    def inner():
        for x in xs: walk()
`;
  assert.deepEqual((await session.update([{path: "opaque.py", source}], {calls: true})).hotspots, []);
});

test("inherited lookup and instance writes can hide a method on the child", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const files = [
    ["lookup.py", "Parent", "def __getattribute__(self, key): return other"],
    ["write.py", "Parent", "def __init__(self): self.walk = other"],
    ["ordinary.py", "Parent", "def walk(self): pass"],
    ["external.py", "Parent(External)", "pass"],
  ].map(([path, base, body]) => ({
    path,
    source: `class ${base}:
    ${body}
class Child(Parent):
    def walk(self): return sorted(rows)
    def run(self):
        for x in xs: self.walk()`,
  }));
  const {hotspots, callCoverage} = await session.update(files, {calls: true});
  assert.deepEqual(
    hotspots.map((h) => h.call.path),
    ["external.py", "ordinary.py"],
  );
  assert.equal(callCoverage.methodSites, 2);
});

test("an edit moving an unchanged import across a program boundary invalidates both sides", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const padding = {path: "0.ts", source: ""};
  const files = [
    padding,
    {path: "a.ts", source: 'import {walk} from "./b"; while(active)walk()'},
    {path: "b.ts", source: "export function walk(){return rows.includes(1)};while(active)walk()"},
  ];
  const run = () => session.update(files, {calls: true});
  const whole = await run();
  assert.equal(whole.hotspots.length, 2);
  const limit = 8 * 1024 * 1024;
  padding.source = "//" + "x".repeat(limit - 74);
  const split = await run();
  assert.equal(split.callCoverage.jsPartitions, 2);
  assert.equal(split.callCoverage.unresolved, whole.callCoverage.unresolved + 1);
  assert.deepEqual(
    split.hotspots.map((h) => h.call.path),
    ["b.ts"],
  );
  padding.source += "é".repeat(37);
  const joined = await run();
  assert.deepEqual(joined.hotspots, whole.hotspots);
  assert.deepEqual(joined.callCoverage, {...whole.callCoverage, files: 2, skippedOversize: ["0.ts"]});
  assert.equal(joined.stats.graphFiles, 2);
  assert.equal(joined.stats.graphTransfers, 2); // The previous request exceeded the retention limit.
  files.shift();
  const deleted = await run();
  assert.equal(deleted.stats.graphFiles, 0);
  assert.deepEqual(deleted.callCoverage.skippedOversize, []);
});

test("only changed call groups cross the worker boundary, including newly resolvable imports", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const js = {path: "x.ts", source: "function scan(){return rows.find(f)} while(ready)scan()"};
  const caller = {path: "run.py", source: "from mod import walk\nfor x in xs: walk()"};
  const target = {path: "mod.py", source: "def walk(): return sorted(rows) # é"};
  const run = (...files) => session.update(files, {calls: true});
  const first = await run(js, caller);
  assert.equal(first.hotspots.length, 1);
  const original = structuredClone(first.hotspots);
  first.hotspots[0].chain.length = 0;
  first.callCoverage.skippedSyntax.push("stale");
  const added = await run(target, caller, js);
  assert.deepEqual(
    added.hotspots.map((h) => h.sink.path),
    ["x.ts", "mod.py"],
  );
  assert.deepEqual(added.hotspots.slice(0, 1), original);
  assert.deepEqual(added.callCoverage.skippedSyntax, []);
  assert.equal(added.stats.graphFiles, 2);
  assert.equal(added.stats.graphTransfers, 1);
  assert.equal(added.stats.graphBytes, Buffer.byteLength(target.source));
  const reordered = await run(js, caller, target);
  assert.equal(reordered.stats.graphFiles, 0);
  assert.deepEqual(reordered.hotspots, added.hotspots);
  const removed = await run(js, caller);
  assert.equal(removed.stats.graphFiles, 1);
  assert.equal(removed.stats.graphBytes, 0);
  assert.deepEqual(removed.hotspots, original);
  await session.update([js, caller, target]);
  const enabled = await run(js, caller, target);
  assert.deepEqual(enabled.hotspots, added.hotspots);
  assert.deepEqual(enabled.callCoverage, added.callCoverage);
});

test("direct constructor bodies and borrowed calls agree with the structural reference", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const path = "borrowed.ts",
    source = `for (const row of rows) {
 new (function(){ refs.sort() })();
 new Task(function(){ refs.sort() });
 Array.prototype.includes.call(items,row);
 (Array.prototype.sort as Sorter).apply(items,[]);
 sort.run.call(items);
 }`;
  const expected = await scanWithTreeSitter(path, source);
  assert.deepEqual(
    expected.findings.map((f) => f.location.startLine),
    [2, 4, 5],
  );
  assert.deepEqual((await session.update([{path, source}])).results, [expected]);
});

test("Django-style dictionary lookup is not evidence of a linear traversal", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = `class Registry:
    def __init__(self):
        self.registry = {}
    def contains(self, item):
        return item in self.registry
    def run(self):
        for item in items: self.contains(item)
def local(x):
    keys = {1, 2}
    return x in keys
for x in xs: local(x)
`;
  const run = (source) => session.update([{path: "lookup.py", source}], {calls: true});
  assert.deepEqual((await run(source)).hotspots, []);
  const changed = await run(source.replace("{}", "[]").replace("{1, 2}", "unknown"));
  assert.equal(changed.hotspots.length, 2);
  assert(changed.hotspots.every((h) => h.cost.includes("lookup")));
});

test("a caller reusing its input objects cannot poison the graph cache during a scan", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const file = {path: "x.ts", source: "function scan(){return rows.find(f)} while(ready)scan()"};
  const input = [{...file}];
  const pending = session.update(input, {calls: true});
  input[0].source = "";
  const first = await pending;
  assert.equal(first.hotspots.length, 1);
  const warm = await session.update([file], {calls: true});
  assert.equal(warm.stats.parses, 0);
  assert.deepEqual(warm.hotspots, first.hotspots);
});

test("the call graph distinguishes declaration-time evaluation, immediate execution and deferred work", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = `function scan(){return rows.includes(1)}
 for (const x of xs) {
   (function(){ scan() }).call(null);
   (()=>scan()).apply(null,[]);
   new (function(){scan()})();
   new Task(function(){scan()});
   const o={ [scan()](){scan()} };
   class C { method(@dec(scan()) x=scan()){scan()} }
   (scan as Function)();
   scan.call(null);
   scan.bind(null);
 }`;
  const {hotspots} = await session.update([{path: "x.ts", source}], {calls: true});
  assert.deepEqual(
    hotspots.map((h) => h.call.line),
    [3, 4, 5, 7, 8, 9, 10],
  );
});

test("Python coroutine construction is deferred until awaited, including self calls", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = `async def work():
    for y in ys: pass
class A:
    async def method(self): return sorted(rows)
    async def run(self):
        for x in xs:
            work()
            self.method()
            await work()
            await self.method()
`;
  const {hotspots} = await session.update([{path: "x.py", source}], {calls: true});
  assert.deepEqual(
    hotspots.map((h) => h.call.line),
    [9, 10],
  );
});

test("class declarations defer instance fields while evaluating static fields and computed keys", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = `function work(){return rows.includes(1)}
 function factory(){return class { value=work() }}
 while(active){
   class A {
     value=work();
     static once=work();
     [work()]=work();
     static { work(); }
   }
   factory();
 }`;
  const {hotspots} = await session.update([{path: "fields.ts", source}], {calls: true});
  assert.deepEqual(
    hotspots.map((h) => h.call.line),
    [6, 7, 8],
  );
});

test("Python graph order and equal-length witness selection do not depend on snapshot order", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const files = ["a", "b"].map((name) => ({
    path: name + ".py",
    source: "def walk(): return sorted(xs)\nfor x in xs: walk()",
  }));
  files.push({
    path: "main.py",
    source:
      "from b import walk as first\nfrom a import walk as second\ndef run(): first(); second()\nfor x in xs: run()",
  });
  const read = async () => (await session.update(files, {calls: true})).hotspots;
  const expected = await read();
  files.reverse();
  assert.deepEqual(await read(), expected);
  session.close();
  assert.deepEqual(await read(), expected);
});

test("only Python parameter names shadow calls, excluding annotations, comments and defaults", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = `def search(): return sorted(rows)
def work(mode="sorted"): return sorted(rows)
def lookup(callback: search=search, /, **options): return search()
def typed(x: "sorted", *, name=search()): return sorted(rows)
def comments(x, # sorted
             y): return sorted(rows)
def plain(search): return search()
def annotated(search: Fn = None): return search()
def variadic(*search: Args): return search()
def keywords(**search): return search()
def default_only(x=search()) -> search(): return x
for x in xs:
    work()
    lookup()
    typed(x)
    comments(x,x)
    plain(x)
    annotated(x)
    variadic(x)
    keywords()
    default_only()
`;
  const {hotspots} = await session.update([{path: "args.py", source}], {calls: true});
  assert.deepEqual(
    hotspots.map((h) => h.chain.map((fn) => fn.name)),
    [["work"], ["lookup", "search"], ["typed"], ["comments"]],
  );
});

test("parent-package imports resolve the captured initializer and respect module ambiguity", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const files = [
    {path: "pkg/__init__.py", source: "def walk(): return sorted(rows)"},
    {path: "pkg/sub/main.py", source: "from .. import walk as go\nfor x in xs: go()"},
  ];
  const run = () => session.update(files, {calls: true});
  assert.deepEqual(
    (await run()).hotspots.map((h) => h.sink.path),
    ["pkg/__init__.py"],
  );
  files.push({path: "pkg.py", source: "def walk(): pass"});
  assert.deepEqual((await run()).hotspots, []);
});

test("a scheduled abort interrupts graph construction on a warm structural cache", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const files = [{path: "x.ts", source: "function work(){return rows.includes(1)} while(active)work()"}];
  await session.update(files);
  const controller = new AbortController();
  const pending = session.update(files, {calls: true, signal: controller.signal});
  setImmediate(() => controller.abort());
  await assert.rejects(pending, {name: "AbortError"});
  const result = await session.update(files, {calls: true});
  assert.equal(result.stats.parses, 0);
  assert.equal(result.hotspots.length, 1);
});

test("large Python groups reuse bounded inputs and resolve imports across the retained prefix", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const caller = {path: "a.py", source: "from z import walk\nfor x in xs: walk(x)"};
  const callee = {path: "z.py", source: "def walk(x): return sorted(x)\n#" + "x".repeat(8 * 1024 * 1024)};
  const run = () => session.update([caller, callee], {calls: true, workers: 1});
  const before = await run();
  assert.equal(before.hotspots.length, 1);
  callee.source = "def walk(x): return x";
  const removed = await run();
  assert.deepEqual(removed.hotspots, []);
  assert.equal(removed.stats.graphTransfers, 1);
  assert.equal(removed.stats.graphBytes, Buffer.byteLength(callee.source));
  callee.source = "def walk(x): return sorted(x)";
  assert.deepEqual((await run()).hotspots, before.hotspots);
});

test("named iteration callbacks follow current bindings and skip custom methods and deferred bodies", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = [
    'import {walk as lookup} from "./lib";',
    "items.map(lookup);",
    "items.map(x => lookup(x));",
    "items.map(other, lookup);",
    "function shadow(lookup) { items.map(lookup); }",
    "function* later(x) { yield refs.find(x); } items.map(later);",
    "class Custom { *map(fn) { yield fn(1); } }",
    "new Custom().map(lookup); new Custom().map(x => lookup(x));",
    "const local = (x) => lookup(x); items.some((local!));",
    "const custom = { map(fn) { return 0; } }; custom.map(lookup);",
  ].join("\n");
  const lib = {path: "lib.ts", source: "export function walk(x) {return refs.includes(x)}"};
  const files = [{path: "use.ts", source}, lib];
  const first = await session.update(files, {calls: true});
  assert.deepEqual(
    first.hotspots.map((h) => [h.call.line, h.chain.map((fn) => fn.name), h.operation]),
    [
      [2, ["walk"], "includes"],
      [3, ["walk"], "includes"],
      [9, ["local", "walk"], "includes"],
    ],
  );
  assert.deepEqual(first.hotspots[0].chain[0].dispatch, {kind: "iteration-callback", method: "map", candidates: 1});
  lib.source = "export function walk(x) {return index.has(x)}";
  assert.deepEqual((await session.update(files, {calls: true})).hotspots, []);
});

test("snapshot library signatures preserve variable-length scans and skip bounded literal lookups", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const source = [
    'function fixed(x) { return (["Block", "Line"] as const).includes(x); }',
    "function dynamic(x) { return [...xs].indexOf(x); }",
    "function typed(xs: string[], x: string) { return xs.lastIndexOf(x); }",
    "while (active) { fixed(x); dynamic(x); typed(xs, x); }",
    'function stringSearch(s: string) { return s.indexOf(":"); }',
    "while (active) stringSearch(input);",
    "function check(bytes: Uint8Array) {return bytes.includes(1)}",
    "function custom(xs: LookupArray) {return xs.includes(1)}",
    "while (active) {check(bytes); custom(xs);}",
    "function run(xs: Float32Array) {xs.map(dynamic)}",
  ].join("\n");
  const signatures = `
    interface Array<T> { lastIndexOf(x:T):number }
    interface String { indexOf(x:string):number }
    interface Uint8Array { includes(value:number):boolean }
    interface LookupArray { includes(value:number):boolean }
    interface Float32Array { map(f:Function):Float32Array }`;
  const {hotspots} = await session.update(
    [
      {path: "index.ts", source},
      {path: "lib.d.ts", source: signatures},
    ],
    {calls: true},
  );
  assert.deepEqual(
    hotspots.map((h) => h.chain[0].name),
    ["dynamic", "typed", "stringSearch", "check", "dynamic"],
  );
});

test("Python graph reuse follows component splits, new exports and ambiguous packages in snapshot order", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const callee = {path: "z.py", source: "class lookup: pass"};
  const caller = {path: "a.py", source: "# 🐍\nfrom z import lookup as go\nfor item in rows: go(item)"};
  const middle = {path: "m.py", source: "def f(): return sorted(xs)\nfor row in rows: f()"};
  const files = [callee, middle, caller];
  async function check(count, paths, transfers = 1) {
    const result = await session.update(files, {calls: true});
    const cold = new Session();
    try {
      const fresh = await cold.update([...files].reverse(), {calls: true});
      assert.deepEqual(result.hotspots, fresh.hotspots);
      assert.deepEqual(result.callCoverage, fresh.callCoverage);
    } finally {
      cold.close();
    }
    assert.deepEqual(
      result.hotspots.map((h) => h.call.path),
      paths,
    );
    assert.equal(result.stats.graphFiles, count);
    assert.equal(result.stats.graphTransfers, transfers);
  }
  await check(3, ["m.py"], 3);
  callee.source += "\n# class only";
  await check(1, ["m.py"]);
  callee.source = "def lookup(x): return sorted(xs)\nfor item in rows: lookup(item)";
  await check(2, ["a.py", "m.py", "z.py"]);
  middle.source += "\n# unrelated";
  await check(1, ["a.py", "m.py", "z.py"]);
  files.push({path: "z/__init__.py", source: "# ambiguous even without a function"});
  await check(3, ["m.py", "z.py"]);
  files.pop();
  await check(2, ["a.py", "m.py", "z.py"], 0);
  callee.source = "def lookup(";
  await check(2, ["m.py"]);
});

test("omitted Python wrappers cannot extend a function, loop or deferred scope over its siblings", async (t) => {
  const session = new Session();
  t.after(() => session.close());
  const caller = {path: "caller.py", source: "from lib import work\nfor x in rows: work(x)"};
  const library = {path: "lib.py", source: "def work(x): return sorted(x)\nwork = None"};
  const {hotspots} = await session.update([caller, library], {calls: true});
  assert.deepEqual(hotspots, []);
  library.source = [
    "def work(x): return False",
    "sorted(rows)",
    "def heavy(x): return sorted(x)",
    "for x in rows: pass",
    "[heavy(x)]",
    "for y in rows:",
    "    deferred = lambda x: heavy(x)",
    "    [[heavy(y)]]",
  ].join("\n");
  const result = await session.update([caller, library], {calls: true});
  assert.deepEqual(
    result.hotspots.map((h) => [h.call.path, h.call.line]),
    [["lib.py", 8]],
  );
});
