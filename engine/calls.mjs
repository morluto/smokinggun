// Resolve symbols only inside the supplied snapshot. Never load a target's
// tsconfig, implementation modules, plugins, or dependency declarations.
import ts from "typescript";
import {relative} from "node:path";
import {prepareSnapshotTypeScriptAnalysis} from "../dist/context/index.js";
import {iterationMethods} from "../dist/scanners/loop-context.js";

const lookups = new Set(["includes", "indexOf", "lastIndexOf"]);
const collectionTypes = new Set([
  "Array",
  "ReadonlyArray",
  "String",
  "Map",
  "ReadonlyMap",
  "Set",
  "ReadonlySet",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Uint16Array",
  "Uint32Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
]);
// noLib prevents implicit libraries, but the snapshot itself can contain
// global library declarations (for example, TypeScript's lib.es5.d.ts).
function librarySignature(decl) {
  const parent = decl.parent;
  return (
    ts.isInterfaceDeclaration(parent) &&
    collectionTypes.has(parent.name.text) &&
    ts.isSourceFile(parent.parent) &&
    parent.parent.isDeclarationFile &&
    !ts.isExternalModule(parent.parent)
  );
}
function operation(node, checker) {
  if (ts.isIterationStatement(node, false)) return "loop";
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
  const name = node.expression.name.text;
  if (lookups.has(name)) {
    let receiver = node.expression.expression;
    while (wrapper(receiver)) receiver = receiver.expression;
    // The built-in lookup on a fresh literal has a fixed comparison bound.
    // Traversal still visits element expressions and call arguments.
    if (ts.isArrayLiteralExpression(receiver) && !receiver.elements.some(ts.isSpreadElement)) return;
  } else if (!iterationMethods.has(name)) return;
  // Even when resolution cannot select a body, an overload or a generator
  // declared by the project defeats inference from a method name alone.
  const declarations = checker.getSymbolAtLocation(node.expression.name)?.declarations;
  if (!declarations?.length || declarations.every(librarySignature)) return name;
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

function enclosingCallback(fn, checker) {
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
  if (call.arguments[0] === expr && iterationMethods.has(operation(call, checker))) return "iteration";
}

// The worker preserves input identity only for retained, unchanged files.
// Never keep a program, checker or resolved edge across requests.
const syntax = new WeakMap();

export function javascriptCalls(files, {cacheSyntax, root, location, record, recordCallback, witness, callCoverage}) {
  const input = prepareSnapshotTypeScriptAnalysis(root, files, cacheSyntax ? syntax : undefined);
  const checker = input.program?.getTypeChecker();
  const children = new Map(),
    sources = [];
  function visit(node, owner, repeated, definition) {
    const outerOwner = owner,
      outerRepeated = repeated;
    if (ts.isFunctionLike(node)) {
      const callback = enclosingCallback(node, checker);
      if (callback === "iteration") repeated = true;
      else if (!callback) {
        owner = node;
        repeated = false;
      }
    }
    const targets = ts.isCallExpression(node) ? targetsOf(node, checker, children) : undefined;
    const name = !targets && operation(node, checker);
    if (name && owner && !witness.has(owner)) witness.set(owner, {operation: name, sink: location(node)});
    if (ts.isCallExpression(node)) {
      record(node, owner, repeated, targets, ts.isIdentifier(node.expression) ? undefined : "receiver-type");
      if (iterationMethods.has(name) && node.arguments.length) {
        let arg = node.arguments[0];
        while (wrapper(arg)) arg = arg.expression;
        const callback = directTarget(arg, checker);
        if (callback) recordCallback(arg, callback, name);
      }
    }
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
}
