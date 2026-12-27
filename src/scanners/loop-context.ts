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
  visit: (child: Node, depth: number, outer: boolean) => void,
  nested?: (clause: Node) => void,
): void {
  let first = true;
  for (const child of node.namedChildren) {
    if (child.type === "for_in_clause") {
      if (!first || (depth > 0 && node.type !== "generator_expression")) nested?.(child);
      if (first) {
        first = false;
        for (const [index, part] of child.namedChildren.entries()) {
          const target = child.fieldNameForNamedChild(index) === "left";
          visit(part, target ? depth + 1 : depth, !target);
        }
        continue;
      }
    }
    visit(child, depth + 1, false);
  }
}

export function isPythonCallableBody(node: Node, index: number): boolean {
  return (
    (node.type === "function_definition" || node.type === "lambda") && node.fieldNameForNamedChild(index) === "body"
  );
}

export function isInvokedLambda(node: Node): boolean {
  if (node.type !== "lambda") return false;
  const body = node.childForFieldName("body");
  let parent = node.parent;
  while (parent?.type === "parenthesized_expression") {
    node = parent;
    parent = node.parent;
  }
  if (!body || parent?.type !== "call" || parent.childForFieldName("function")?.id !== node.id) return false;
  const pending = [body];
  while (pending.length) {
    const current = pending.pop();
    if (!current) break;
    if (current.type === "yield") return false;
    for (const [i, child] of current.namedChildren.entries()) {
      if (current.fieldNameForNamedChild(i) !== "body") pending.push(child);
    }
  }
  return true;
}
