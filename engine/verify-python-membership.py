"""Compare line-level membership candidates with CPython syntax, offline.

Read one JSON object per captured file with path, source and reported lines.
Only lines containing an actual in/not in comparison are in this comparison.
The structural rule also covers calls such as container.find(...).
"""

import ast
import json
import sys


class Regions(ast.NodeVisitor):
    def __init__(self):
        self.repeated = False
        self.comparisons = set()
        self.expected = set()

    def within(self, repeated, *nodes):
        previous, self.repeated = self.repeated, repeated
        for node in nodes:
            self.visit(node)
        self.repeated = previous

    def visit_For(self, node):
        self.visit(node.iter)
        self.within(True, node.target, *node.body)
        self.within(self.repeated, *node.orelse)

    visit_AsyncFor = visit_For

    def visit_While(self, node):
        self.within(True, node.test, *node.body)
        self.within(self.repeated, *node.orelse)

    def visit_FunctionDef(self, node):
        self.within(self.repeated, *node.decorator_list, node.args)
        if node.returns:
            self.visit(node.returns)
        self.within(False, *node.body)

    visit_AsyncFunctionDef = visit_FunctionDef

    @staticmethod
    def contains_yield(body):
        pending = [body]
        while pending:
            current = pending.pop()
            if isinstance(current, (ast.Yield, ast.YieldFrom)):
                return True
            if isinstance(current, ast.Lambda):
                pending.append(current.args)
            else:
                pending.extend(ast.iter_child_nodes(current))
        return False

    def visit_Call(self, node):
        if isinstance(node.func, ast.Lambda) and not self.contains_yield(node.func.body):
            self.within(self.repeated, node.func.args, node.func.body, *node.args, *node.keywords)
        else:
            self.generic_visit(node)

    def visit_Lambda(self, node):
        self.visit(node.args)
        self.within(False, node.body)

    def visit_ListComp(self, node):
        first, *later = node.generators
        self.visit(first.iter)
        self.within(True, first.target, *first.ifs)
        for clause in later:
            self.within(True, clause.iter, clause.target, *clause.ifs)
        if isinstance(node, ast.DictComp):
            self.within(True, node.key, node.value)
        else:
            self.within(True, node.elt)

    visit_SetComp = visit_DictComp = visit_GeneratorExp = visit_ListComp

    def visit_Compare(self, node):
        if any(isinstance(op, (ast.In, ast.NotIn)) for op in node.ops):
            self.comparisons.add(node.lineno)
            if self.repeated:
                self.expected.add(node.lineno)
        self.generic_visit(node)


def verify(stream):
    counts = dict(files=0, comparisons=0, expected=0, missed=0, extra=0)
    for line in stream:
        file = json.loads(line)
        regions = Regions()
        regions.visit(ast.parse(file["source"], filename=file["path"]))
        reported = regions.comparisons.intersection(file["reported"])
        counts["files"] += 1
        counts["comparisons"] += len(regions.comparisons)
        counts["expected"] += len(regions.expected)
        for key, lines in (("missed", regions.expected - reported),
                           ("extra", reported - regions.expected)):
            if lines:
                print(file["path"], key, sorted(lines), file=sys.stderr)
                counts[key] += len(lines)
    print(json.dumps(counts))
    return int(not counts["files"] or counts["missed"] + counts["extra"] > 0)


if __name__ == "__main__":
    sys.exit(verify(sys.stdin))
