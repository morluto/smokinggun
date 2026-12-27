import {posix} from "node:path";

// Both the partitioner and resolver must consider the same candidate paths.
export function pythonImport(path, text) {
  const match = /^from\s+([\w.]+)\s+import\s+(\w+)(?:\s+as\s+(\w+))?$/.exec(text);
  if (!match) return;
  const [, spec, name, alias] = match;
  const dots = spec.match(/^\.*/)[0].length;
  // Resolve parent packages without retaining a trailing slash on bare imports.
  const base = dots ? posix.dirname(path) : "";
  const target = posix.join(base, "../".repeat(Math.max(0, dots - 1)), spec.slice(dots).replaceAll(".", "/") || ".");
  return {file: target + ".py", pkg: posix.join(target, "__init__.py"), name, local: alias ?? name};
}

// A binding is usable only if the whole scope contains one supported definition.
// Inspect all bindings before following calls, including later assignments.
function bind(scope, name, value) {
  scope.names.set(name, scope.names.has(name) ? undefined : value);
}
function block(scope, text) {
  for (const name of text.match(/[\p{ID_Start}_][\p{ID_Continue}]*/gu) ?? []) bind(scope, name);
}

function shadowed(locals, name) {
  for (let current = locals; current; current = current.parent) {
    if (current.names.has(name)) return true;
  }
  return false;
}

function collect(path, source, facts, witness) {
  const bytes = Buffer.from(source);
  // Coordinates from the cursor are byte columns. Advance monotonically and
  // expose the same UTF-16 columns as the TypeScript side of the graph.
  let line = 1,
    lineStart = 0,
    offset = 0,
    column = 1;
  function point(row, col) {
    while (line < row) {
      lineStart = bytes.indexOf(10, lineStart) + 1;
      offset = lineStart;
      column = 1;
      line++;
    }
    column += bytes.toString("utf8", offset, lineStart + col).length;
    offset = lineStart + col;
    return {path, line, column};
  }
  const lookups = [],
    writes = [];
  const module = {names: new Map(), calls: []};
  const stack = [{depth: 0, end: Infinity, scope: module}];
  for (const fact of facts) {
    const [level, row, col, kind, role, start, end, nodeEnd] = fact.split(" ");
    const depth = Number(level);
    // Facts omit wrappers such as expression_statement. A deeper fact
    // beginning past the previous node belongs to a different subtree.
    while (stack.at(-1).depth >= depth || stack.at(-1).end <= Number(start)) stack.pop();
    const parent = stack.at(-1);
    if (parent.skip) continue;
    // A generator evaluates its first iterable immediately. Do not inherit
    // facts from its deferred body, including nested comprehensions.
    if (parent.generator && (depth !== parent.depth + 1 || (kind !== "first_clause" && kind !== "local"))) continue;
    if (parent.deferredTarget && Number(start) < parent.targetEnd) continue;
    const {scope} = parent;
    const text = () => bytes.toString("utf8", Number(start), Number(end));
    const location = () => point(Number(row), Number(col));
    if (kind === "parameter") {
      const name = text();
      if (scope.cls && role === "first") scope.receiver = name === "self";
      bind(scope, name);
      continue;
    }
    if (kind === "write") {
      const member = /^self\s*\.\s*(\w+)$/.exec(text());
      if (scope.cls && member) writes.push({scope, locals: parent.locals, name: member[1], indexed: role === "indexed"});
      continue;
    }
    if (kind === "target") {
      if (/\bself\b/.test(text())) scope.rebound = true;
      if (role === "indexed" && /^\w+$/.test(text())) bind(scope, text(), {indexed: true});
      else block(scope, text());
      continue;
    }
    if (kind === "local") {
      parent.locals.names.add(text());
      continue;
    }
    if (nodeEnd === undefined) throw new Error("Missing Python node boundary. Rebuild the native worker.");
    const iterable = parent.targetEnd !== undefined && Number(start) >= parent.targetEnd;
    const locals = iterable ? parent.locals.parent : parent.locals;
    const frame = {depth, end: Number(nodeEnd), scope, locals};
    stack.push(frame);
    if (kind === "first_clause") {
      frame.targetEnd = Number(end);
      frame.deferredTarget = parent.generator;
    } else if (kind === "generator" || kind === "comprehension") {
      frame.generator = kind === "generator";
      frame.locals = {parent: locals, names: new Set()};
      if (!frame.generator && scope !== module && !witness.has(scope))
        witness.set(scope, {operation: "loop", sink: location()});
    } else if (kind === "omit") frame.skip = true;
    else if (kind === "await") frame.awaiting = true;
    else if (kind === "class") {
      const header = /^class\s+(\w+)\s*(?:\(\s*(\w*)\s*\))?\s*:\s*$/.exec(text());
      if (!header || depth !== 1) {
        block(scope, text());
        frame.skip = true;
        continue;
      }
      const cls = {className: header[1], baseName: header[2], names: new Map(), writes: new Map(), children: []};
      bind(module, header[1], cls);
      frame.scope = cls;
    } else if (kind === "function_definition" || kind === "coroutine") {
      const name = text();
      const fn = {name, path, coroutine: kind === "coroutine", location: location(), names: new Map()};
      if (scope.className && depth === 3) fn.cls = scope;
      const supported = fn.cls || (scope === module && depth === 1);
      bind(scope, name, supported ? fn : undefined);
      if (!supported) frame.skip = true;
      frame.scope = fn;
    } else if (kind === "bind") {
      if (scope.cls && /\bself\b/.test(text())) scope.rebound = true;
      block(scope, text());
      frame.skip = true;
    } else if (kind === "import_from_statement" || kind === "import_statement") {
      const binding = depth === 1 && pythonImport(path, text());
      if (binding) {
        bind(scope, binding.local, binding);
      } else if (text().includes("*")) scope.opaque = true;
      else block(scope, text());
      frame.skip = true;
    } else if (kind === "skip") {
      const match = /(?:class|def)\s+([\p{ID_Continue}]+)/u.exec(text());
      if (match) bind(scope, match[1]);
      frame.skip = true;
    } else if (kind === "opaque" || kind === "yield") scope.opaque = true;
    else if (kind === "call" || kind === "dynamic") {
      if (role !== "once" && role !== "repeated")
        throw new Error("Missing Python call context. Rebuild the native worker.");
      const callee = text();
      const receiver = kind === "call" ? callee : "self";
      const hidden = shadowed(locals, receiver);
      module.calls.push({
        scope,
        awaited: parent.awaiting && depth === parent.depth + 1,
        name: !hidden && kind === "call" ? callee : undefined,
        method: !hidden && kind === "dynamic" ? /^self\.(\w+)$/.exec(callee)?.[1] : undefined,
        call: location(),
        repeated: role === "repeated",
        // Comprehensions in a class body cannot see the names it defines.
        // Their first iterable can, and carries no comprehension locals.
        enclosing: scope === module || (scope.className && locals) ? undefined : scope,
      });
    } else if (kind === "loop" || kind === "membership") {
      if (scope !== module && !witness.has(scope)) {
        if (kind === "membership") lookups.push({scope, operand: text(), sink: location()});
        else witness.set(scope, {operation: kind, sink: location()});
      }
    }
  }
  // A comprehension binds all of its targets, including names that follow an
  // attribute write. Decide which receiver was written once they are known.
  for (const {scope, locals, name, indexed} of writes) {
    if (shadowed(locals, "self")) continue;
    const known = scope.cls.writes;
    known.set(name, indexed && scope.name === "__init__" && !known.has(name));
  }
  // A later competing binding cancels the literal evidence. Prefer an
  // explicit loop witness over a lookup whose cost is unknown.
  for (const {scope, operand, sink} of lookups) {
    const member = /^self\.(\w+)$/.exec(operand);
    if (
      witness.has(scope) ||
      scope.names.get(operand)?.indexed ||
      (scope.receiver && member && scope.cls.writes.get(member[1]))
    )
      continue;
    witness.set(scope, {operation: "membership", sink});
  }
  for (const cls of module.names.values()) {
    if (!cls?.className || !cls.baseName) continue;
    const base = module.names.get(cls.baseName);
    if (base?.className) {
      cls.base = base;
      base.children.push(cls);
    } else if (cls.baseName !== "object") cls.opaque = true;
  }
  return module;
}

// Only plain local single inheritance. Refuse ambiguous or incomplete
// hierarchies instead of guessing from all methods with the same name.
function implementations(scope, method, awaited) {
  if (!scope.receiver || scope.rebound || scope.opaque) return;
  const queue = [scope.cls],
    targets = new Set();
  for (const cls of queue) {
    if (queue.length > 16) return;
    let current = cls,
      body;
    for (let n = 0; current; current = current.base) {
      // A visible instance write or lookup override can hide even the
      // nearest class method. A missing distant base alone does not refute it.
      if (++n > 16 || current.writes.has(method) || current.names.has("__getattribute__")) return;
      if (body) continue;
      if (current.opaque) return;
      if (current.names.has(method)) {
        body = current.names.get(method);
        if (!body?.receiver || body.opaque || (body.coroutine && !awaited)) return;
      }
    }
    if (!body) return;
    targets.add(body);
    if (queue.length + cls.children.length > 16) return;
    queue.push(...cls.children);
  }
  return [...targets];
}

// Only file-local bindings and sinks survive an edit. Rebuild import
// resolution, sorted() witnesses and propagation in the current graph.
export function preparePythonModule({path, source, facts, complete}) {
  if (!complete) return {path};
  const sinks = new Map();
  return {path, module: collect(path, source, facts, sinks), sinks};
}

export function pythonCalls(files, {record, witness, callCoverage}) {
  const modules = new Map();
  for (const {path, module, sinks} of files) {
    if (!module) {
      callCoverage.skippedSyntax.push(path);
      continue;
    }
    callCoverage.files++;
    modules.set(path, module);
    for (const [owner, sink] of sinks) witness.set(owner, sink);
  }
  for (const module of modules.values()) {
    for (const {scope, enclosing, name, method, call, repeated, awaited} of module.calls) {
      if (method) {
        record(call, scope, repeated, module.opaque ? undefined : implementations(scope, method, awaited), "self");
        continue;
      }
      let target = module.names.get(name);
      if (target?.file) {
        const file = modules.get(target.file),
          pkg = modules.get(target.pkg);
        const imported = file && pkg ? undefined : (file ?? pkg);
        target = imported && !imported.opaque ? imported.names.get(target.name) : undefined;
      }
      const shadowed = scope.opaque || module.opaque || enclosing?.names.has(name);
      if (shadowed || !target?.location || target.opaque || (target.coroutine && !awaited)) {
        callCoverage.unresolved++;
        if (!shadowed && name === "sorted" && !module.names.has(name) && scope !== module && !witness.has(scope))
          witness.set(scope, {operation: "sorted", sink: call});
        continue;
      }
      record(call, scope === module ? undefined : scope, repeated, [target]);
    }
  }
}
