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
  if (python.length) groups.push({files: python, python: true});
  return {groups, skippedOversize};
}

export function combineCalls(groups, skippedOversize) {
  const hotspots = [],
    callCoverage = emptyCoverage();
  callCoverage.skippedOversize = skippedOversize;
  for (const {python, result} of groups) {
    if (!python) callCoverage.jsPartitions++;
    for (const hotspot of result.hotspots) hotspots.push(hotspot);
    for (const path of result.callCoverage.skippedSyntax) callCoverage.skippedSyntax.push(path);
    for (const key of ["files", "resolved", "unresolved", "polymorphic", "methodSites"])
      callCoverage[key] += result.callCoverage[key];
  }
  return {hotspots, callCoverage};
}
