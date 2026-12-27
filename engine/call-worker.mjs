import {parentPort} from "node:worker_threads";
import {relative, resolve} from "node:path";
import {preparePythonModule, pythonCalls} from "./python-calls.mjs";
import {emptyCoverage} from "./call-groups.mjs";

// Each message describes complete, independent groups. A path alone references
// a retained input. Never resolve a missing import from this cache.
const previous = new Map();
let javascriptCalls;
parentPort.on("message", async ({groups, drop}) => {
  const results = [];
  // Keep earlier programs collectible while compiling a large snapshot.
  // A full multi-program request retires the worker after this batch.
  const cacheSyntax = groups.filter((group) => !group.python).length === 1;
  for (const {files, python, retain} of groups) {
    if (!python) javascriptCalls ??= (await import("./calls.mjs")).javascriptCalls;
    const inputs = files.map((file, index) => {
      const input = typeof file === "string" ? previous.get(file) : python ? preparePythonModule(file) : file;
      if (!input) throw new Error("Missing call worker input: " + file);
      if (index < retain) previous.set(input.path, input);
      return input;
    });
    results.push(analyzeGroup({python, files: inputs, cacheSyntax}));
  }
  // An input scheduled for eviction may still be referenced by this request.
  for (const path of drop) previous.delete(path);
  parentPort.postMessage(results);
});

// Propagate one shortest witness backwards. Each function enters the queue
// once, even in a recursive component. No inferred execution counts.
function analyzeGroup({files, python, cacheSyntax}) {
  const hotspots = [];
  const callCoverage = emptyCoverage();
  const root = resolve("snapshot");
  const incoming = new Map(),
    witness = new Map(),
    sites = [];
  function location(node) {
    if (node.path) return node;
    const file = node.getSourceFile();
    const {line, character} = file.getLineAndCharacterOfPosition(node.getStart(file));
    return {path: relative(root, file.fileName).replaceAll("\\", "/"), line: line + 1, column: character + 1};
  }
  function record(call, owner, repeated, targets, kind) {
    if (!targets?.length) {
      callCoverage.unresolved++;
      return;
    }
    callCoverage.resolved++;
    if (kind) callCoverage.methodSites++;
    if (targets.length > 1) callCoverage.polymorphic++;
    const dispatch = kind ? {kind, candidates: targets.length} : undefined;
    for (const target of targets) {
      if (repeated) sites.push({call, target, dispatch});
      if (owner) {
        if (!incoming.has(target)) incoming.set(target, []);
        incoming.get(target).push({owner, call, dispatch});
      }
    }
  }
  // A callback argument is an implicit repetition site, not another
  // syntactic call. Keep the coverage counters about actual call nodes.
  function recordCallback(call, target, method) {
    sites.push({call, target, dispatch: {kind: "iteration-callback", method, candidates: 1}});
  }
  if (python) pythonCalls(files, {record, witness, callCoverage});
  else javascriptCalls(files, {cacheSyntax, root, location, record, recordCallback, witness, callCoverage});
  for (const target of witness.keys()) {
    for (const {owner, call, dispatch} of incoming.get(target) ?? []) {
      if (!witness.has(owner)) witness.set(owner, {target, call, dispatch});
    }
  }
  for (const {call, target, dispatch} of sites) {
    if (!witness.has(target)) continue;
    const chain = [];
    let fn = target,
      edge = dispatch;
    for (;;) {
      const step = witness.get(fn);
      const name = fn.path ? fn.name : (fn.name?.getText() ?? fn.parent.name?.getText() ?? "<anonymous>");
      chain.push({
        name,
        ...(edge ? {dispatch: edge} : {}),
        ...location(fn.location ?? fn),
        ...(step.call ? {callsAt: location(step.call)} : {}),
      });
      if (!step.target) {
        hotspots.push({
          call: location(call),
          chain,
          operation: step.operation,
          sink: step.sink,
          confidence: "candidate",
          cost:
            step.operation === "membership"
              ? "O(m × lookup cost), container and hashing costs unknown"
              : step.operation === "sorted" || step.operation === "sort" || step.operation === "toSorted"
                ? "O(m n log n) if each sort costs O(n log n)"
                : "O(m n) if each traversal costs O(n)",
          assumptions: [
            ...(dispatch?.kind === "iteration-callback"
              ? [`The receiver's ${dispatch.method} invokes its first argument as an iteration callback`]
              : []),
            "m executions of the indicated operation through this call site",
            "n bounds the elements visited or sorted per execution",
            "The indicated implementation executes and the operation has the assumed cost",
            "Other work and recursive multiplicity are not bounded here",
          ],
        });
        break;
      }
      edge = step.dispatch;
      fn = step.target;
    }
  }
  return {hotspots, callCoverage};
}
