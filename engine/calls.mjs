// Resolve symbols only inside the supplied snapshot. Never load a target's
// tsconfig, implementation modules, plugins, or dependency declarations.
import {pythonCalls} from "./python-calls.mjs";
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

function method(type, key) {
  if (
    type.isUnionOrIntersection() ||
    type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)
  )
    return;
  const symbol = type.getProperty(key.text);
  if (symbol?.declarations?.length !== 1) return;
  const decl = symbol.valueDeclaration;
  if (!decl || decl.getSourceFile().isDeclarationFile) return;
  if (ts.isMethodDeclaration(decl) && decl.body && !decl.asteriskToken) return decl;
  if (
    (ts.isPropertyAssignment(decl) || ts.isPropertyDeclaration(decl)) &&
    decl.initializer &&
    (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) &&
    !decl.initializer.asteriskToken
  )
    return decl.initializer;
}
// Index explicit class inheritance once. TypeScript structural compatibility
// alone is insufficient evidence of a runtime subclass relationship.
function indexClasses(node, checker, children) {
  if (ts.isClassDeclaration(node) && node.name && node.heritageClauses) {
    const type = checker.getTypeAtLocation(node.name);
    if (type.isClass())
      for (const base of type.getBaseTypes() ?? []) {
        if (!base.symbol) continue;
        if (!children.has(base.symbol)) children.set(base.symbol, new Set());
        children.get(base.symbol).add(type);
      }
  }
  ts.forEachChild(node, (child) => indexClasses(child, checker, children));
}

function wrapper(node) {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node)
  );
}
function forwarded(expr) {
  return ts.isPropertyAccessExpression(expr) && (expr.name.text === "call" || expr.name.text === "apply");
}
function targetsOf(call, checker, children) {
  let expr = call.expression;
  while (wrapper(expr)) expr = expr.expression;
  const targets = resolveTargets(expr, checker, children);
  if (targets || !forwarded(expr)) return targets;
  // Only follow Function.call/apply on an actual callable receiver.
  expr = expr.expression;
  while (wrapper(expr)) expr = expr.expression;
  if (checker.getTypeAtLocation(expr).getCallSignatures().length) return resolveTargets(expr, checker, children);
}
function resolveTargets(expr, checker, children) {
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
    const key = ts.isPropertyAccessExpression(expr) ? expr.name : expr.argumentExpression;
    if (!key || (ts.isElementAccessExpression(expr) && !ts.isStringLiteral(key))) return;
    const type = checker.getTypeAtLocation(expr.expression);

    const alternatives = type.isUnion() ? type.types : [type];
    if (alternatives.length > 16) return;
    const types = new Set(alternatives);
    if (!ts.isNewExpression(expr.expression) && expr.expression.kind !== ts.SyntaxKind.SuperKeyword) {
      for (const receiver of types) {
        if (!receiver.isClass()) continue;
        for (const subtype of children.get(receiver.symbol) ?? []) {
          types.add(subtype);
          if (types.size > 16) return;
        }
      }
    }
    const targets = [...types].map((t) => method(t, key));
    if (targets.every(Boolean)) return [...new Set(targets)];
    return;
  }
  const fn = directTarget(expr, checker);
  if (fn) return [fn];
}

function directTarget(expr, checker) {
  if (!ts.isIdentifier(expr)) return;
  let symbol = checker.getSymbolAtLocation(expr);
  if (!symbol) return;
  const imported = (symbol.flags & ts.SymbolFlags.Alias) !== 0;
  if (imported) symbol = checker.getAliasedSymbol(symbol);
  if (symbol.declarations?.length !== 1) return;
  const decl = symbol.valueDeclaration;
  // Script globals in separate files may have unrelated execution contexts.
  if (!decl || (!imported && decl.getSourceFile() !== expr.getSourceFile())) return;
  if (ts.isFunctionDeclaration(decl) && decl.body && !decl.asteriskToken) return decl;
  if (
    ts.isVariableDeclaration(decl) &&
    decl.parent.flags & ts.NodeFlags.Const &&
    decl.initializer &&
    !decl.initializer.asteriskToken &&
    (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
  )
    return decl.initializer;
}

function enclosingCallback(fn, checker, children) {
  if (fn.asteriskToken) return;
  let expr = fn;
  while (wrapper(expr.parent)) expr = expr.parent;
  const call = expr.parent;
  if (ts.isNewExpression(call) && call.expression === expr && ts.isFunctionExpression(fn)) return "immediate";
  if (
    forwarded(call) &&
    call.expression === expr &&
    ts.isCallExpression(call.parent) &&
    call.parent.expression === call
  )
    return "immediate";
  if (!ts.isCallExpression(call)) return;
  if (call.expression === expr) return "immediate";
  if (
    call.arguments[0] === expr &&
    ts.isPropertyAccessExpression(call.expression) &&
    iterationMethods.has(call.expression.name.text) &&
    !targetsOf(call, checker, children)
  )
    return "iteration";
}

// Bound compiler memory by grouping neighboring paths. A cut import has no
// declaration in its program and must remain unresolved.
export function analyzeCalls(files, signal, cache, limit = 8 * 1024 * 1024) {
  const js = [],
    python = [];
  for (const file of files) {
    if (/\.(?:[cm]?js|jsx|ts|tsx)$/i.test(file.path)) js.push(file);
    else if (cache.get(file.path).row.facts) python.push(file);
  }
  // Stable insertion order also breaks ties between shortest witnesses.
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  js.sort(byPath);
  python.sort(byPath);
  const hotspots = [];
  const callCoverage = {
    status: "partial",
    files: 0,
    skippedSyntax: [],
    skippedOversize: [],
    jsPartitions: 0,
    resolved: 0,
    unresolved: 0,
    polymorphic: 0,
    methodSites: 0,
    scope:
      "Snapshot candidates only. JS/TS calls crossing partitions, unknown runtime dispatch and unsupported Python bindings may be missing.",
  };
  let batch = [],
    bytes = 0;
  function flush() {
    if (!batch.length) return;
    callCoverage.jsPartitions++;
    analyzeGroup(batch, signal, cache, hotspots, callCoverage, false);
    batch = [];
    bytes = 0;
  }
  for (const file of js) {
    const size = Buffer.byteLength(file.source);
    if (size > limit) {
      callCoverage.skippedOversize.push(file.path);
      continue;
    }
    if (bytes + size > limit) flush();
    batch.push(file);
    bytes += size;
  }
  flush();
  if (python.length) analyzeGroup(python, signal, cache, hotspots, callCoverage, true);
  return {hotspots, callCoverage};
}

// Propagate one shortest witness backwards. Each function enters the queue
// once, even in a recursive component. No inferred execution counts.
function analyzeGroup(files, signal, cache, hotspots, callCoverage, python) {
  const root = resolve("snapshot");
  const input = prepareSnapshotTypeScriptAnalysis(
    root,
    files.map(({path, source}) => ({path, text: source})),
  );
  const checker = input.program?.getTypeChecker();
  const children = new Map(),
    sources = [];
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
  function visit(node, owner, repeated, definition) {
    const outerOwner = owner,
      outerRepeated = repeated;
    signal?.throwIfAborted();
    if (ts.isFunctionLike(node)) {
      const callback = enclosingCallback(node, checker, children);
      if (callback === "iteration") repeated = true;
      else if (!callback) {
        owner = node;
        repeated = false;
      }
    }
    const targets = ts.isCallExpression(node) ? targetsOf(node, checker, children) : undefined;
    if (owner && !targets && !witness.has(owner)) {
      const name = operation(node);
      if (name) witness.set(owner, {operation: name, sink: location(node)});
    }
    if (ts.isCallExpression(node))
      record(node, owner, repeated, targets, ts.isIdentifier(node.expression) ? undefined : "receiver-type");
    const loop = ts.isIterationStatement(node, false);
    const setup = ts.isForStatement(node)
      ? node.initializer
      : ts.isForOfStatement(node) || ts.isForInStatement(node)
        ? node.expression
        : undefined;
    ts.forEachChild(node, (child) => {
      if (
        ts.isPropertyDeclaration(node) &&
        node.initializer === child &&
        !node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
      ) {
        // An instance field is initialized at construction, not declaration.
        visit(child, undefined, false);
      } else if (ts.isDecorator(child) && definition) visit(child, definition.owner, definition.repeated);
      else if (ts.isDecorator(child)) visit(child, outerOwner, outerRepeated);
      else if (ts.isComputedPropertyName(child)) visit(child, outerOwner, outerRepeated);
      else if (ts.isParameter(child)) visit(child, owner, repeated, {owner: outerOwner, repeated: outerRepeated});
      else visit(child, owner, repeated || (loop && child !== setup));
    });
  }
  for (const file of input.program?.getSourceFiles() ?? []) {
    if (file.isDeclarationFile) continue;
    if (input.program.getSyntacticDiagnostics(file).length) {
      callCoverage.skippedSyntax.push(relative(root, file.fileName).replaceAll("\\", "/"));
      continue;
    }
    callCoverage.files++;
    sources.push(file);
    indexClasses(file, checker, children);
  }
  for (const file of sources) visit(file, undefined, false);
  if (python) pythonCalls(files, cache, {record, witness, callCoverage, signal});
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
}
