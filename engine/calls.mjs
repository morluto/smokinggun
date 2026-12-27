// Resolve symbols only inside the supplied snapshot. Never load a target's
// tsconfig, implementation modules, plugins, or dependency declarations.
import ts from "typescript";
import {relative, resolve} from "node:path";
import {prepareSnapshotTypeScriptAnalysis} from "../dist/context/index.js";
import {iterationMethods} from "../dist/scanners/loop-context.js";

const operations = new Set([...iterationMethods, "includes", "indexOf", "lastIndexOf"]);
function operation(node) {
  if (ts.isIterationStatement(node, false)) return "loop";
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
  const name = node.expression.name.text;
  if (operations.has(name)) return name;
}

function targetOf(call, checker) {
  if (!ts.isIdentifier(call.expression)) return;
  let symbol = checker.getSymbolAtLocation(call.expression);
  if (!symbol) return;
  const imported = (symbol.flags & ts.SymbolFlags.Alias) !== 0;
  if (imported) symbol = checker.getAliasedSymbol(symbol);
  if (symbol.declarations?.length !== 1) return;
  const decl = symbol.valueDeclaration;
  // Script globals in separate files may have unrelated execution contexts.
  if (!decl || (!imported && decl.getSourceFile() !== call.getSourceFile())) return;
  if (ts.isFunctionDeclaration(decl) && decl.body) return decl;
  if (
    ts.isVariableDeclaration(decl) &&
    decl.parent.flags & ts.NodeFlags.Const &&
    decl.initializer &&
    (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
  )
    return decl.initializer;
}

function enclosingCallback(fn) {
  let expr = fn;
  while (ts.isParenthesizedExpression(expr.parent)) expr = expr.parent;
  const call = expr.parent;
  if (!ts.isCallExpression(call)) return;
  if (call.expression === expr) return "immediate";
  if (
    call.arguments[0] === expr &&
    ts.isPropertyAccessExpression(call.expression) &&
    iterationMethods.has(call.expression.name.text)
  )
    return "iteration";
}

// Propagate one shortest witness backwards. Each function enters the queue
// once, even in a recursive component. No inferred execution counts.
export function analyzeCalls(files, signal) {
  const root = resolve("snapshot");
  const input = prepareSnapshotTypeScriptAnalysis(
    root,
    files.map(({path, source}) => ({path, text: source})),
  );
  const hotspots = [];
  const callCoverage = {
    status: "partial",
    files: 0,
    skippedSyntax: [],
    resolved: 0,
    unresolved: 0,
    scope:
      "Direct JS/TS function calls and const function bindings. Dynamic calls, virtual dispatch and unselected imports are unresolved.",
  };
  if (!input.program) return {hotspots, callCoverage};
  const checker = input.program.getTypeChecker();
  const incoming = new Map(),
    witness = new Map(),
    sites = [];
  function location(node) {
    const file = node.getSourceFile();
    const {line, character} = file.getLineAndCharacterOfPosition(node.getStart(file));
    return {path: relative(root, file.fileName).replaceAll("\\", "/"), line: line + 1, column: character + 1};
  }
  function visit(node, owner, repeated) {
    signal?.throwIfAborted();
    if (ts.isFunctionLike(node)) {
      const callback = enclosingCallback(node);
      if (callback === "iteration") repeated = true;
      else if (!callback) {
        owner = node;
        repeated = false;
      }
    }
    if (owner && !witness.has(owner)) {
      const name = operation(node);
      if (name) witness.set(owner, {operation: name, sink: location(node)});
    }
    if (ts.isCallExpression(node)) {
      const target = targetOf(node, checker);
      if (!target) callCoverage.unresolved++;
      else {
        callCoverage.resolved++;
        if (repeated) sites.push({call: node, target});
        if (owner) {
          if (!incoming.has(target)) incoming.set(target, []);
          incoming.get(target).push({owner, call: node});
        }
      }
    }
    const loop = ts.isIterationStatement(node, false);
    const setup = ts.isForStatement(node)
      ? node.initializer
      : ts.isForOfStatement(node) || ts.isForInStatement(node)
        ? node.expression
        : undefined;
    ts.forEachChild(node, (child) => visit(child, owner, repeated || (loop && child !== setup)));
  }
  for (const file of input.program.getSourceFiles()) {
    if (file.isDeclarationFile) continue;
    if (input.program.getSyntacticDiagnostics(file).length) {
      callCoverage.skippedSyntax.push(relative(root, file.fileName).replaceAll("\\", "/"));
      continue;
    }
    callCoverage.files++;
    visit(file, undefined, false);
  }
  for (const target of witness.keys()) {
    for (const {owner, call} of incoming.get(target) ?? []) {
      if (!witness.has(owner)) witness.set(owner, {target, call});
    }
  }
  for (const {call, target} of sites) {
    if (!witness.has(target)) continue;
    const chain = [];
    let fn = target;
    for (;;) {
      const step = witness.get(fn);
      const name = fn.name?.getText() ?? fn.parent.name?.getText() ?? "<anonymous>";
      chain.push({name, ...location(fn), ...(step.call ? {callsAt: location(step.call)} : {})});
      if (!step.target) {
        hotspots.push({
          call: location(call),
          chain,
          operation: step.operation,
          sink: step.sink,
          confidence: "candidate",
          cost:
            step.operation === "sort" || step.operation === "toSorted"
              ? "O(m n log n) if each sort costs O(n log n)"
              : "O(m n) if each traversal costs O(n)",
          assumptions: [
            "m executions of the indicated operation through this call site",
            "n bounds the elements visited or sorted per execution",
            "Other work and recursive multiplicity are not bounded here",
          ],
        });
        break;
      }
      fn = step.target;
    }
  }
  return {hotspots, callCoverage};
}
