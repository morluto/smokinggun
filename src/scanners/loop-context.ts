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
