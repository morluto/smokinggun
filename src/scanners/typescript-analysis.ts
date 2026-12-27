import {iterationMethods} from "./loop-context.js";
import {createHash} from "node:crypto";
import {relative, resolve} from "node:path";
import * as ts from "typescript";
import type {FindingV2, LocationV1, ProblemV1} from "../protocol/index.js";
import {semanticScannerId, semanticScannerVersion, type TypeScriptSemanticResult} from "./typescript-semantic.js";
import {
  buildPreparedTypeScriptIndex,
  isSelectedTypeScriptSource,
  prepareTypeScriptAnalysis,
  prepareSnapshotTypeScriptAnalysis,
  type TypeScriptSourceInput,
  type TypeScriptIndexResult,
} from "../context/index.js";
import {isWithinRoot, portablePath} from "../paths.js";

/** Synchronous snapshot entrypoint used inside the bounded semantic worker. */
export function scanTypeScriptSnapshotSynchronously(
  root: string,
  sources: ReadonlyArray<TypeScriptSourceInput>,
  signal?: AbortSignal,
): TypeScriptSemanticResult {
  return scanPreparedTypeScript(root, prepareSnapshotTypeScriptAnalysis(root, sources), signal);
}

/** Analyze one selected TypeScript source set with one shared compiler Program and TypeChecker. */
export function scanTypeScriptSynchronously(
  root: string,
  files: ReadonlyArray<string>,
  signal?: AbortSignal,
): TypeScriptSemanticResult {
  return scanPreparedTypeScript(root, prepareTypeScriptAnalysis(files), signal);
}

function scanPreparedTypeScript(
  root: string,
  analysis: ReturnType<typeof prepareTypeScriptAnalysis>,
  signal?: AbortSignal,
): TypeScriptSemanticResult {
  if (analysis._tag === "NoSupportedTypeScriptSources")
    return {...buildPreparedTypeScriptIndex(root, analysis, signal), findings: []};
  const {program} = analysis;
  const findings: FindingV2[] = [];
  let context: Exclude<TypeScriptIndexResult, {readonly state: "unavailable"}> | undefined;
  try {
    const index = buildPreparedTypeScriptIndex(root, analysis, signal);
    if (index.state === "unavailable") return {...index, findings: []};
    context = index;
    const checker = program.getTypeChecker();
    const absoluteRoot = resolve(root);
    for (const sourceFile of program.getSourceFiles()) {
      signal?.throwIfAborted();
      const sourcePath = resolve(sourceFile.fileName);
      if (
        sourceFile.isDeclarationFile ||
        !isWithinRoot(absoluteRoot, sourcePath) ||
        !isSelectedTypeScriptSource(analysis, sourcePath)
      )
        continue;
      const relativePath = portablePath(relative(absoluteRoot, sourceFile.fileName));
      const visit = (node: ts.Node, depth: number, decoratorDepth = depth): void => {
        const loopDepth = ts.isFunctionLike(node) ? functionDepth(node, depth) : depth;
        signal?.throwIfAborted();
        const setup = ts.isForStatement(node)
          ? node.initializer
          : ts.isForOfStatement(node) || ts.isForInStatement(node)
            ? node.expression
            : undefined;
        const nextDepth = loopDepth + (isLoop(node) ? 1 : 0);
        if (loopDepth > 0 && ts.isCallExpression(node)) {
          const {name, receiver} = collectionCall(node);
          if (name !== undefined && collectionOperationNames.has(name)) {
            const receiverType =
              receiver === undefined ? undefined : checker.typeToString(checker.getTypeAtLocation(receiver));
            const typed = receiverType !== undefined && collectionTypePattern.test(receiverType);
            findings.push(
              makeFinding(
                relativePath,
                sourceFile,
                node,
                typed ? "type-informed" : "candidate",
                typed
                  ? `TypeScript checker resolved ${receiverType} before a ${name} call inside a loop.`
                  : `Collection operation ${name} appears inside a loop; the receiver type is unresolved.`,
                typed
                  ? "Precompute an index or combine the collection pass while preserving ordering and mutation semantics."
                  : "Inspect the receiver type and consider a precomputed lookup or one-pass transformation.",
                [
                  typed ? `receiver type: ${receiverType}` : "receiver type was unknown",
                  `enclosing loop depth: ${loopDepth}`,
                ],
                "typescript-collection-operation-in-loop",
              ),
            );
          }
        }
        ts.forEachChild(node, (child) => {
          if (ts.isDecorator(child)) visit(child, decoratorDepth);
          else if (ts.isParameter(child)) visit(child, loopDepth, depth);
          else if (ts.isComputedPropertyName(child)) visit(child, depth);
          // Generator parameters run on invocation, but the body waits for next().
          else if (ts.isFunctionExpression(node) && node.asteriskToken && child === node.body) visit(child, 0);
          else visit(child, child === setup ? loopDepth : nextDepth);
        });
      };
      visit(sourceFile, 0);
    }
    return {...context, findings: dedupe(findings)};
  } catch (cause: unknown) {
    const diagnostic: ProblemV1 = {
      schemaVersion: "smokinggun.problem.v1",
      code: "typescript-semantic-failed",
      message: "TypeScript semantic scanning was unavailable.",
      detail: cause instanceof Error ? cause.message : "Unknown TypeScript compiler failure.",
      recovery: "Inspect the TypeScript project configuration and rerun the scan.",
    };
    if (context === undefined) return {state: "unavailable", diagnostics: [diagnostic], findings: dedupe(findings)};
    return {
      state: "partial",
      diagnostics: [...context.diagnostics, diagnostic],
      findings: dedupe(findings),
      index: context.index,
    };
  }
}

function isWrapper(node: ts.Node) {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node)
  );
}

function unwrap(expression: ts.Expression): ts.Expression {
  while (isWrapper(expression)) expression = expression.expression;
  return expression;
}

function functionDepth(node: ts.Node, depth: number): number {
  let expression = node;
  while (isWrapper(expression.parent)) expression = expression.parent;
  const member = expression.parent;
  if (
    ts.isPropertyAccessExpression(member) &&
    member.expression === expression &&
    (member.name.text === "call" || member.name.text === "apply")
  )
    return ts.isCallExpression(member.parent) && member.parent.expression === member ? depth : 0;
  if (ts.isNewExpression(member) && ts.isFunctionExpression(node) && member.expression === expression) return depth;
  const call = member;
  if (!ts.isCallExpression(call)) return 0;
  if (call.expression === expression) return depth;
  return call.arguments[0] === expression &&
    ts.isPropertyAccessExpression(call.expression) &&
    iterationMethods.has(call.expression.name.text)
    ? depth + 1
    : 0;
}

const collectionOperationNames = new Set([...iterationMethods, "includes", "indexOf"]);
const collectionTypePattern = /(?:\[\]|Array<|ReadonlyArray<|Set<|Map<|string)/;

function makeFinding(
  path: string,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  confidence: FindingV2["confidence"],
  message: string,
  suggestion: string,
  assumptions: ReadonlyArray<string>,
  ruleId: string,
): FindingV2 {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  const line = start.line + 1;
  const id = `sg_${createHash("sha256")
    .update(`${path}\0${line}\0${ruleId}\0${node.getText(sourceFile)}`)
    .digest("hex")
    .slice(0, 16)}`;
  const location: LocationV1 = {
    path,
    startLine: line,
    startColumn: start.character,
    endLine: end.line + 1,
    endColumn: end.character,
  };
  return {
    schemaVersion: "smokinggun.finding.v2",
    id,
    scanner: semanticScannerId,
    scannerVersion: semanticScannerVersion,
    ruleId,
    language: "typescript",
    kind: ruleId,
    claimClass: "theoretical-estimate",
    severity: ruleId === "typescript-call-in-loop" ? "high" : "medium",
    confidence,
    status: "unvalidated",
    relatedFindings: [],
    message,
    suggestion,
    location,
    assumptions: [...assumptions],
    evidence: [`${semanticScannerId}:${ruleId}`],
    complexity: {current: "repeated work per enclosing loop", expected: "indexed, batched, or one-pass work"},
  };
}

function collectionCall(node: ts.CallExpression) {
  const callee = unwrap(node.expression);
  if (ts.isPropertyAccessExpression(callee)) {
    const name = callee.name.text;
    if (name === "call" || name === "apply") {
      const target = unwrap(callee.expression);
      if (ts.isPropertyAccessExpression(target)) return {name: target.name.text, receiver: node.arguments[0]};
    }
    return {name, receiver: callee.expression};
  }
  return {name: ts.isIdentifier(callee) ? callee.text : undefined, receiver: undefined};
}

function isLoop(node: ts.Node): boolean {
  return (
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node)
  );
}

function dedupe(findings: ReadonlyArray<FindingV2>): ReadonlyArray<FindingV2> {
  const seen = new Set<string>();
  return findings.filter((finding) => {
    if (seen.has(finding.id)) return false;
    seen.add(finding.id);
    return true;
  });
}
