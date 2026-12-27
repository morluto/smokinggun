import {isLoopSetupOrExit, isMembershipOperator, iterationMethods} from "./loop-context.js";
import type {Node} from "web-tree-sitter";
import {inspectWithTreeSitter, type ParseCoverage} from "../parsers/tree-sitter-runtime.js";
import {makeFinding} from "./structural-finding.js";
import type {FindingV2} from "../protocol/index.js";

const loopTypes = new Set([
  "for_statement",
  "for_in_statement",
  "for_of_statement",
  "enhanced_for_statement",
  "foreach_statement",
  "for_range_loop",
  "while_statement",
  "do_statement",
  "for_expression",
  "for_in_expression",
  "do_block",
]);
const callTypes = new Set([
  "call",
  "call_expression",
  "method_invocation",
  "call_expression_statement",
  "invocation_expression",
  "function_call_expression",
]);

export type TreeStructuralResult = {
  readonly findings: ReadonlyArray<FindingV2>;
  readonly coverage: ParseCoverage;
};

/** Derive syntax findings from named Tree-sitter nodes, retaining the parser as the structural source of truth. */
export async function scanWithTreeSitter(
  path: string,
  source: string,
  signal?: AbortSignal,
): Promise<TreeStructuralResult> {
  const result = await inspectWithTreeSitter(path, source, (root) => collectFindings(root, path), signal);
  return {findings: result._tag === "inspected" ? result.value : [], coverage: result.coverage};
}

function collectFindings(root: Node, path: string): ReadonlyArray<FindingV2> {
  const findings: FindingV2[] = [];
  const seen = new Set<string>();
  const javascript = /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path);
  const visit = (node: Node, depth: number, decoratorDepth = depth): void => {
    const loopDepth = javascript && functionTypes.has(node.type) ? functionDepth(node, depth) : depth;
    const isLoop = loopTypes.has(node.type);
    if (loopDepth > 0 && isLoop)
      add(
        makeFinding(
          path,
          node.startPosition.row + 1,
          "nested-or-callback-loop",
          "medium",
          "Tree-sitter found an iterative region inside another iterative region.",
          "Check whether indexing, grouping, batching, or a single-pass algorithm can remove repeated scans.",
          ["input bounds, runtime frequency, and dependency between the iterations are unknown"],
        ),
      );
    if (loopDepth > 0) {
      if (callTypes.has(node.type)) {
        const callee = findCalleeName(node, javascript);
        if (callee !== undefined) {
          if (isSortMethod(callee)) {
            add(
              makeFinding(
                path,
                node.startPosition.row + 1,
                "sort-in-loop",
                "high",
                "Tree-sitter found sorting inside iterative code.",
                "Move sorting out of the loop or use a heap/binary-search strategy if intermediate order is needed.",
                ["sort cost depends on collection size"],
              ),
            );
          } else if (isTransformMethod(callee)) {
            add(
              makeFinding(
                path,
                node.startPosition.row + 1,
                "repeated-scan",
                "medium",
                "Tree-sitter found a collection transform inside iterative code.",
                "Consider precomputing an index/grouping or combining passes.",
                ["the transform may traverse a collection once per enclosing iteration"],
              ),
            );
          } else if (isMembershipMethod(callee)) {
            add(
              makeFinding(
                path,
                node.startPosition.row + 1,
                "membership-in-loop",
                "medium",
                "Tree-sitter found a membership or search operation inside iterative code.",
                "Consider a Set/Map or precomputed lookup if equality and ordering semantics allow it.",
                ["the right-hand collection type and size are unknown"],
              ),
            );
          }
        }
      } else if (
        node.type === "comparison_operator" ||
        node.type === "binary_expression" ||
        node.type === "binary_expression_inner"
      ) {
        if (node.children.some(isMembershipOperator)) {
          add(
            makeFinding(
              path,
              node.startPosition.row + 1,
              "membership-in-loop",
              "medium",
              "Tree-sitter found a membership or search operation inside iterative code.",
              "Consider a Set/Map or precomputed lookup if equality and ordering semantics allow it.",
              ["the right-hand collection type and size are unknown"],
            ),
          );
        }
      }
    }
    for (const [index, child] of node.namedChildren.entries()) {
      if (child.type === "decorator") visit(child, decoratorDepth);
      else if (child.type === "formal_parameters") visit(child, loopDepth, depth);
      else if (node.type === "formal_parameters") visit(child, loopDepth, decoratorDepth);
      else if (child.type === "computed_property_name") visit(child, depth);
      else if (node.type === "generator_function" && child.type === "statement_block") visit(child, 0);
      else visit(child, isLoop && !isLoopSetupOrExit(node, index, child) ? loopDepth + 1 : loopDepth);
    }
  };
  visit(root, 0);
  return findings;

  function add(finding: FindingV2): void {
    const key = `${finding.location.path}\0${finding.location.startLine}\0${finding.ruleId}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(finding);
  }
}

/** Extract the callee identifier from a call-expression node. */
function findCalleeName(node: Node, javascript: boolean): string | undefined {
  let callee =
    node.childForFieldName("function") ??
    node.childForFieldName("name") ??
    node.childForFieldName("method") ??
    node.childForFieldName("callee") ??
    node.namedChildren.find((child) => !isArgumentContainer(child.type));
  if (callee === undefined || callee.type === "subscript_expression") return undefined;
  if (javascript) callee = unwrap(callee);
  if (javascript && callee.type === "member_expression") {
    const method = callee.childForFieldName("property")?.text;
    if (method === "call" || method === "apply") {
      const object = callee.childForFieldName("object");
      const target = object && unwrap(object);
      return target?.type === "member_expression" ? target.childForFieldName("property")?.text : undefined;
    }
    return method;
  }
  // A receiver named "map" or "sort" says nothing about the invoked method.
  return lastIdentifier(callee);
}

function lastIdentifier(node: Node): string | undefined {
  if (
    node.type === "identifier" ||
    node.type === "property_identifier" ||
    node.type === "field_identifier" ||
    node.type === "method_identifier" ||
    node.type === "simple_identifier" ||
    node.type === "name" ||
    node.type === "constant"
  ) {
    return node.text;
  }
  if (
    node.type === "type_argument_list" ||
    node.type === "type_arguments" ||
    isArgumentContainer(node.type) ||
    callTypes.has(node.type)
  )
    return undefined;
  const children = node.namedChildren;
  for (let index = children.length - 1; index >= 0; index--) {
    const child = children[index];
    if (child === undefined) continue;
    const name = lastIdentifier(child);
    if (name !== undefined) return name;
  }
  return undefined;
}

function isArgumentContainer(type: string): boolean {
  return type === "arguments" || type === "argument_list" || type === "value_arguments";
}

const functionTypes = new Set([
  "function_declaration",
  "function_expression",
  "arrow_function",
  "method_definition",
  "generator_function",
  "generator_function_declaration",
]);

const expressionWrappers = new Set([
  "parenthesized_expression",
  "as_expression",
  "satisfies_expression",
  "type_assertion",
  "non_null_expression",
]);

function unwrap(node: Node): Node {
  while (expressionWrappers.has(node.type)) {
    const child = node.namedChildren.find((n) => !n.isExtra && n.type !== "type_arguments");
    if (!child) break;
    node = child;
  }
  return node;
}

function functionDepth(node: Node, depth: number): number {
  let expression = node;
  while (expression.parent && expressionWrappers.has(expression.parent.type)) expression = expression.parent;
  const parent = expression.parent;
  if (parent?.type === "member_expression") {
    const method = parent.childForFieldName("property")?.text;
    const call = parent.parent;
    return (method === "call" || method === "apply") &&
      call?.type === "call_expression" &&
      call.childForFieldName("function")?.id === parent.id
      ? depth
      : 0;
  }
  if (
    parent?.type === "new_expression" &&
    node.type === "function_expression" &&
    parent.childForFieldName("constructor")?.id === expression.id
  )
    return depth;
  if (parent?.type === "call_expression" && parent.childForFieldName("function")?.id === expression.id) return depth;
  if (parent?.type !== "arguments" || parent.namedChildren.find((child) => !child.isExtra)?.id !== expression.id)
    return 0;
  const callee = parent.parent?.childForFieldName("function");
  const method = callee?.childForFieldName("property")?.text;
  return method !== undefined && iterationMethods.has(method) ? depth + 1 : 0;
}

function isSortMethod(name: string): boolean {
  const normalized = name.toLowerCase();
  return normalized === "sort" || normalized === "sorted" || normalized === "tosorted";
}

function isTransformMethod(name: string): boolean {
  return ["filter", "map", "reduce", "some", "every", "foreach", "flatmap", "reduceright"].includes(name.toLowerCase());
}

function isMembershipMethod(name: string): boolean {
  return ["includes", "indexof", "find", "findindex", "findlast", "findlastindex", "contains", "in_array"].includes(
    name.toLowerCase(),
  );
}
