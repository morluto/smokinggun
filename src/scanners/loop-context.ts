import type {Node} from "web-tree-sitter";

// Setup still runs once per enclosing iteration. Only omit the current loop's depth.
export function isLoopSetupOrExit(loop: Node, index: number, child: Node): boolean {
  const field = loop.fieldNameForNamedChild(index);
  return (
    field === "initializer" ||
    field === "init" ||
    field === "right" ||
    field === "value" ||
    field === "alternative" ||
    child.type === "range_clause"
  );
}

export function isMembershipOperator(node: Node): boolean {
  return node.type === "in" || node.type === "not in";
}

// Only the first argument to these methods is an iteration callback.
export const iterationMethods = new Set([
  "every",
  "filter",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "flatMap",
  "forEach",
  "map",
  "reduce",
  "reduceRight",
  "some",
  "sort",
  "toSorted",
]);

export function isPythonComprehension(type: string): boolean {
  return (
    type === "list_comprehension" ||
    type === "set_comprehension" ||
    type === "dictionary_comprehension" ||
    type === "generator_expression"
  );
}

// The result precedes the clauses in the syntax tree. Only the first iterable
// runs in the enclosing context. Later iterables are evaluated per outer item.
export function visitComprehension(
  node: Node,
  depth: number,
  visit: (child: Node, depth: number, outer: boolean, nested: boolean) => void,
): void {
  let first = true;
  for (const child of node.namedChildren) {
    const clause = child.type === "for_in_clause";
    const outer = clause && first;
    const nested = clause && (!first || (depth > 0 && node.type !== "generator_expression"));
    visit(child, outer ? depth : depth + 1, outer, nested);
    if (clause) first = false;
  }
}

export function isDeferredPythonBody(node: Node, index: number): boolean {
  return (
    (node.type === "function_definition" || node.type === "lambda") && node.fieldNameForNamedChild(index) === "body"
  );
}
