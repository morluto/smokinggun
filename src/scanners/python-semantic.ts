import {
  isPythonComprehension,
  visitComprehension,
  isPythonCallableBody,
  isInvokedLambda,
  isLoopSetupOrExit,
  isMembershipOperator,
} from "./loop-context.js";
import {inspectWithTreeSitter, type ParseCoverage} from "../parsers/tree-sitter-runtime.js";
import {makeFinding} from "./structural-finding.js";
import type {FindingV2, ProblemV1} from "../protocol/index.js";

export const pythonSemanticScannerId = "smokinggun.python-semantic";
export const pythonSemanticScannerVersion = "1.0.0";

export type PythonSemanticResult = {
  readonly findings: ReadonlyArray<FindingV2>;
  readonly coverage: ParseCoverage;
  readonly diagnostics: ReadonlyArray<ProblemV1>;
};

/** Infer only scanner-owned Python collection facts; no Python interpreter is required. */
export async function scanPythonSemantic(
  path: string,
  source: string,
  signal?: AbortSignal,
): Promise<PythonSemanticResult> {
  const result = await inspectWithTreeSitter(
    path,
    source,
    (root) => {
      const findings: FindingV2[] = [];
      const seen = new Set<string>();
      const visit = (node: import("web-tree-sitter").Node, loopDepth: number, environment: FlowEnvironment): void => {
        if (isAssignment(node.type)) {
          const right = node.childForFieldName("right") ?? node.childForFieldName("value");
          if (right !== null) visit(right, loopDepth, environment);
          const left = node.childForFieldName("left") ?? node.childForFieldName("target");
          if (left !== null) bindAssignment(left, inferCollectionKind(right), environment);
          return;
        }
        const isLoop = node.type === "for_statement" || node.type === "while_statement";
        if (loopDepth > 0 && node.type === "comparison_operator") {
          const children = node.children;
          for (const [index, operator] of children.entries()) {
            if (!isMembershipOperator(operator)) continue;
            const target = children[index + 1];
            const collection = target?.type === "identifier" ? target.text : undefined;
            const kind = collection === undefined ? "unknown" : resolveCollectionKind(collection, environment);
            if (kind !== "indexed") {
              const line = node.startPosition.row + 1;
              const idKey = `${line}\0${kind}`;
              if (!seen.has(idKey)) {
                seen.add(idKey);
                findings.push(pythonMembershipFinding(path, line, kind));
              }
            }
          }
        }
        if (isPythonComprehension(node.type)) {
          const scope: FlowEnvironment = {parent: environment, values: new Map()};
          for (const clause of node.namedChildren) {
            if (clause.type !== "for_in_clause") continue;
            const target = clause.childForFieldName("left");
            if (target) bindLocalTarget(target, scope);
          }
          visitComprehension(node, loopDepth, (child, depth, outer) =>
            visit(child, depth, outer ? environment : scope),
          );
          return;
        }
        for (const [index, child] of node.namedChildren.entries()) {
          // Defaults, annotations and superclasses run in the enclosing scope.
          const nestedEnvironment: FlowEnvironment =
            isLexicalScope(node.type) && node.fieldNameForNamedChild(index) === "body"
              ? {parent: environment, values: new Map(), classBody: node.type === "class_definition"}
              : environment;
          const depth = isLoop && !isLoopSetupOrExit(node, index, child) ? loopDepth + 1 : loopDepth;
          const childEnvironment = isFlowBlock(node.type, child.type)
            ? cloneEnvironment(nestedEnvironment)
            : nestedEnvironment;
          const body = isPythonCallableBody(node, index);
          if (body) {
            for (const parameter of node.childForFieldName("parameters")?.namedChildren ?? []) {
              const target =
                parameter.childForFieldName("name") ??
                (parameter.type === "typed_parameter" ? parameter.namedChild(0) : parameter);
              if (target) bindLocalTarget(target, childEnvironment);
            }
          } else if (node.type === "for_statement" && node.fieldNameForNamedChild(index) === "body") {
            const target = node.childForFieldName("left");
            if (target) bindLocalTarget(target, childEnvironment);
          }
          visit(child, body && !isInvokedLambda(node) ? 0 : depth, childEnvironment);
        }
      };
      visit(root, 0, {values: new Map()});
      return findings;
    },
    signal,
  );
  return pythonResult(result.coverage, result._tag === "inspected" ? result.value : []);
}

export function pythonResult(coverage: ParseCoverage, findings: readonly FindingV2[]): PythonSemanticResult {
  return {
    findings,
    coverage,
    diagnostics:
      coverage.status === "complete"
        ? []
        : [
            {
              schemaVersion: "smokinggun.problem.v1",
              code: "python-semantic-coverage",
              message: `Python semantic coverage is ${coverage.status}.`,
              detail: coverage.error,
              recovery: "Inspect the Python file or rerun with a complete pinned grammar.",
            },
          ],
  };
}

export function pythonMembershipFinding(path: string, line: number, kind: "unknown" | "linear"): FindingV2 {
  return {
    ...makeFinding(
      path,
      line,
      "python-collection-membership-in-loop",
      "medium",
      kind === "unknown"
        ? "Python semantic analysis found membership inside a loop, but the collection type is unresolved."
        : `Python semantic analysis inferred a ${kind} membership collection inside a loop.`,
      "Confirm equality, mutation, and ordering semantics before replacing the collection with an indexed lookup.",
      [
        kind === "unknown" ? "collection type was unresolved" : `collection inferred as ${kind}`,
        "the loop and collection sizes were not measured",
      ],
    ),
    scanner: pythonSemanticScannerId,
    scannerVersion: pythonSemanticScannerVersion,
    confidence: kind === "unknown" ? "candidate" : "type-informed",
    claimClass: "theoretical-estimate",
  };
}

type CollectionKind = "linear" | "indexed" | "unknown";

type FlowEnvironment = {
  readonly parent?: FlowEnvironment;
  readonly classBody?: boolean;
  readonly values: Map<string, CollectionKind>;
};

function isAssignment(type: string): boolean {
  return type === "assignment" || type === "annotated_assignment" || type === "augmented_assignment";
}

function isLexicalScope(type: string): boolean {
  return type === "function_definition" || type === "lambda" || type === "class_definition";
}

function isFlowBlock(parentType: string, childType: string): boolean {
  if (parentType === "for_statement" && childType === "else_clause") return true;
  return (
    childType === "block" &&
    ["if_statement", "for_statement", "while_statement", "try_statement", "with_statement", "match_statement"].includes(
      parentType,
    )
  );
}

function cloneEnvironment(environment: FlowEnvironment): FlowEnvironment {
  return {...environment, values: new Map(environment.values)};
}

function bindLocalTarget(node: import("web-tree-sitter").Node, scope: FlowEnvironment): void {
  if (node.type === "attribute" || node.type === "subscript") return;
  if (node.type === "identifier") scope.values.set(node.text, "unknown");
  else for (const child of node.namedChildren) bindLocalTarget(child, scope);
}

function bindAssignment(
  target: import("web-tree-sitter").Node,
  kind: CollectionKind,
  environment: FlowEnvironment,
): void {
  if (target.type === "identifier") {
    environment.values.set(target.text, kind);
    return;
  }
  for (const child of target.namedChildren) bindAssignment(child, "unknown", environment);
}

function inferCollectionKind(node: import("web-tree-sitter").Node | null): CollectionKind {
  if (node === null) return "unknown";
  if (["list", "list_comprehension", "tuple"].includes(node.type)) return "linear";
  if (["set", "set_comprehension", "dictionary", "dictionary_comprehension"].includes(node.type)) return "indexed";
  if (node.type !== "call") return "unknown";
  const callee = node.childForFieldName("function") ?? node.namedChildren[0];
  if (callee?.type !== "identifier") return "unknown";
  if (["set", "frozenset", "dict"].includes(callee.text)) return "indexed";
  if (["list", "tuple"].includes(callee.text)) return "linear";
  return "unknown";
}

// A class body can read its own names. Functions, comprehensions and classes
// nested inside it cannot, so skip enclosing class bodies while walking out.
function resolveCollectionKind(name: string, environment: FlowEnvironment): CollectionKind {
  for (let current: FlowEnvironment | undefined = environment; current !== undefined; current = current.parent) {
    if (current.classBody && current !== environment) continue;
    const kind = current.values.get(name);
    if (kind !== undefined) return kind;
  }
  return "unknown";
}
