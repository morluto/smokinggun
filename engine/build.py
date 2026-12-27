"""Build the experimental worker from pinned parser sources. Run inside engine/."""

import concurrent.futures
import json
import os
from pathlib import Path
import subprocess

out = Path("build")
runtime = out / "tree-sitter/lib"
grammars = json.loads(Path("../grammar.lock.json").read_text())["grammars"]
sources = {g["source"]["repository"]: g["source"]["revision"] for g in grammars}
sources["https://github.com/tree-sitter/tree-sitter.git"] = (
    "808e4b1fc06e269a107c4bd8bd936cc6fde18b00"
)


def checkout(url):
    repo = out / Path(url).stem
    repo.mkdir(parents=True, exist_ok=True)
    git = ["git", "-C", repo]
    subprocess.run([*git, "init", "-q"], check=True)
    rev = sources[url]
    if subprocess.run(
        [*git, "cat-file", "-e", rev], stderr=subprocess.DEVNULL
    ).returncode:
        subprocess.run([*git, "fetch", "--depth=1", url, rev], check=True)
    subprocess.run([*git, "checkout", "-q", "--detach", rev], check=True)
    if subprocess.check_output([*git, "status", "--porcelain"]).strip():
        raise RuntimeError(f"Unexpected changes in {repo}")


def compile_source(item):
    name, src = item
    obj = out / (name + ".o")
    subprocess.run(
        [
            os.getenv("BLOOD_CC", "clang"),
            "-O2",
            "-std=gnu11",
            "-I",
            src.parent,
            "-I",
            runtime / "include",
            "-c",
            src,
            "-o",
            obj,
        ],
        check=True,
    )
    return obj


with concurrent.futures.ThreadPoolExecutor(4) as pool:
    list(pool.map(checkout, sources))
    files = [("runtime", runtime / "src/lib.c")]
    for grammar in grammars:
        lang = grammar["language"]
        root = out / Path(grammar["source"]["repository"]).stem
        if lang in ("typescript", "tsx", "php"):
            root /= lang
        for part in ("parser", "scanner"):
            path = root / "src" / (part + ".c")
            if part == "parser" or path.exists():
                files.append((lang + "-" + part, path))
    objects = list(pool.map(compile_source, files))
archive = out / "libparsers.a"
archive.unlink(missing_ok=True)
subprocess.run(["ar", "rcs", archive, *objects], check=True)
subprocess.run(["blood", "build", "-o", "build/worker"], check=True)
