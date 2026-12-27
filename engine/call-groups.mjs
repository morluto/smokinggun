import {pythonImport} from "./python-calls.mjs";

export const groupByteLimit = 8 * 1024 * 1024;

export function emptyCoverage() {
  return {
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
}

// Only a supported top-level function can be called across Python files.
// Keep this summary on the immutable file entry, including unresolved imports.
function pythonSummary({path, source}, {facts, structural}) {
  const imports = [],
    functions = new Set();
  if (structural.coverage.status !== "complete") return {imports, functions};
  let bytes;
  for (const fact of facts) {
    if (!fact.startsWith("1 ")) continue;
    const [, , , kind, , start, end] = fact.split(" ");
    if (kind !== "import_from_statement" && kind !== "function_definition" && kind !== "coroutine") continue;
    bytes ??= Buffer.from(source);
    const name = bytes.toString("utf8", Number(start), Number(end));
    if (kind === "import_from_statement") {
      const binding = pythonImport(path, name);
      if (binding) imports.push(binding);
    } else functions.add(name);
  }
  return {imports, functions};
}

function pythonGroups(files, cache) {
  const neighbors = new Map();
  for (const file of files) {
    const entry = cache.get(file.path);
    entry.summary ??= pythonSummary(file, entry.row);
    neighbors.set(file.path, []);
  }
  // Re-evaluate names on every snapshot. A newly added module can enable a
  // call or disqualify a package even when it has no matching function.
  for (const {path} of files) {
    for (const {file, pkg, name} of cache.get(path).summary.imports) {
      if (!cache.get(file)?.summary?.functions.has(name) && !cache.get(pkg)?.summary?.functions.has(name)) continue;
      for (const target of [file, pkg]) {
        if (!neighbors.has(target)) continue;
        neighbors.get(path).push(target);
        neighbors.get(target).push(path);
      }
    }
  }
  const groups = [],
    component = new Map();
  for (const file of files) {
    if (!component.has(file.path)) {
      const group = {files: [], python: true};
      groups.push(group);
      const pending = new Set([file.path]);
      for (const path of pending) {
        component.set(path, group);
        for (const neighbor of neighbors.get(path)) pending.add(neighbor);
      }
    }
    component.get(file.path).files.push(file);
  }
  return groups;
}

// Programs are independent. Always repack in path order before comparing
// groups, since changing source length can move untouched files across a cut.
export function partitionCalls(snapshot, cache) {
  const groups = [],
    skippedOversize = [],
    python = [];
  let batch = [],
    bytes = 0;
  snapshot.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of snapshot) {
    const entry = cache.get(file.path);
    const {facts, structural} = entry.row;
    const size = (entry.bytes ??= Buffer.byteLength(file.source));
    if (facts) {
      python.push({...file, facts, complete: structural.coverage.status === "complete"});
      continue;
    }
    if (size > groupByteLimit) {
      skippedOversize.push(file.path);
      continue;
    }
    if (bytes + size > groupByteLimit) {
      groups.push({files: batch, python: false});
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += size;
  }
  if (batch.length) groups.push({files: batch, python: false});
  for (const group of pythonGroups(python, cache)) groups.push(group);
  return {groups, skippedOversize};
}

export function combineCalls(groups, skippedOversize) {
  const hotspots = [],
    callCoverage = emptyCoverage();
  callCoverage.skippedOversize = skippedOversize;
  let pythonStart;
  for (const {python, result} of groups) {
    if (!python) callCoverage.jsPartitions++;
    else pythonStart ??= [hotspots.length, callCoverage.skippedSyntax.length];
    for (const hotspot of result.hotspots) hotspots.push(hotspot);
    for (const path of result.callCoverage.skippedSyntax) callCoverage.skippedSyntax.push(path);
    for (const key of ["files", "resolved", "unresolved", "polymorphic", "methodSites"])
      callCoverage[key] += result.callCoverage[key];
  }
  // Sites from independent components can interleave in the same snapshot.
  // Stable sorting preserves the original visitation order inside each file.
  if (pythonStart) {
    const tail = hotspots.splice(pythonStart[0]);
    tail.sort((a, b) => (a.call.path < b.call.path ? -1 : a.call.path > b.call.path ? 1 : 0));
    for (const h of tail) hotspots.push(h);
    for (const path of callCoverage.skippedSyntax.splice(pythonStart[1]).sort()) callCoverage.skippedSyntax.push(path);
  }
  return {hotspots, callCoverage};
}
