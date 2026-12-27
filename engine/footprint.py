"""Optional Linux benchmark. Sample combined RSS of a fresh host and its workers."""

import json
from pathlib import Path
import subprocess
import sys
import time

driver = """
import {capture, scan} from './engine.mjs';
const {scanWithTreeSitter}=await import(process.env.ORACLE??'../dist/scanners/tree-sitter-structural.js');
const files=await capture(process.argv[1]);
let result=[];
if (process.argv[2]==='oracle') {
  for(const file of files) result.push(await scanWithTreeSitter(file.path,file.source));
} else result=await scan(files,4);
console.log(JSON.stringify({files:result.length,findings:result.reduce((n,r)=>n+r.findings.length,0)}));
"""


def rss(pid):
    total = 0
    # Include Node and its direct worker processes. Shared pages may be counted twice.
    for status in Path("/proc").glob("[0-9]*/status"):
        try:
            rows = dict(
                row.split(":", 1)
                for row in status.read_text().splitlines()
                if ":" in row
            )
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
        if pid in (int(rows["Pid"]), int(rows["PPid"])):
            total += int(rows.get("VmRSS", "0").split()[0])
    return total


def measure(repo, mode):
    with subprocess.Popen(
        ["node", "--input-type=module", "-e", driver, repo, mode],
        stdout=subprocess.PIPE,
        text=True,
    ) as process:
        peak = 0
        while process.poll() is None:
            peak = max(peak, rss(process.pid))
            time.sleep(0.01)
        if process.returncode:
            raise RuntimeError(f"{repo} {mode} failed")
        if not peak:
            raise RuntimeError("No RSS samples")
        return {**json.load(process.stdout), "peakCombinedKiB": peak}


print(
    json.dumps(
        {
            Path(repo).name: {mode: measure(repo, mode) for mode in ("oracle", "four")}
            for repo in sys.argv[1:]
        },
        indent=2,
    )
)
