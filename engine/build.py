"""Build the native or portable Blood worker from pinned parser sources. Run inside engine/."""

import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import subprocess

out = Path("build")
runtime = out / "tree-sitter/lib"
lock = json.loads(Path("../grammar.lock.json").read_text())
grammars = lock["grammars"]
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
            out / "tree-sitter-swift/src" if name == "swift-scanner" else src.parent,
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


def swift_scanner(path):
    # The pinned scanner requests zero elements, then reads and writes a
    # ScannerState. Empty deserialization must also clear raw-string state.
    # FAKE_TRY_BANG is token 32, beyond a 32-bit int (and a wasm32 long).
    fixes = {
        "calloc(0, sizeof(struct ScannerState))": "calloc(1, sizeof(struct ScannerState))",
        "if (length < 4) {": "if (length < 4) {\n        tree_sitter_swift_external_scanner_reset(payload);",
        "1UL << FAKE_TRY_BANG": "1ULL << FAKE_TRY_BANG",
        "1 << suppressor": "1ULL << suppressor",
    }
    text = path.read_text()
    for old, new in fixes.items():
        if text.count(old) != 1:
            raise ValueError("Inspect updated Swift scanner before rebuilding")
        text = text.replace(old, new)
    patched = out / "swift-scanner.c"
    patched.write_text(text)
    return patched


def patched_grammar(root, grammar, portable):
    # Never patch the checkout. Both Blood builds and the standalone
    # web-tree-sitter reference must use the same generated parser.
    lang = grammar["language"]
    dest = out / ("patched-" + lang)
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(root, dest, ignore=shutil.ignore_patterns(".git"))
    patch = Path(grammar["source"]["patch"]).resolve()
    subprocess.run(["patch", "-p1", "-F0", "-i", patch], cwd=dest, check=True)
    version = subprocess.check_output(["tree-sitter", "--version"], text=True).split()[1]
    if version != lock["generator"]["version"]:
        raise ValueError("Install tree-sitter-cli " + lock["generator"]["version"])
    subprocess.run(["tree-sitter", "generate", "--abi", str(grammar["abi"])], cwd=dest, check=True)
    if portable:
        from portable import build_reference

        build_reference(dest, grammar)
    return dest


def parser_sources(portable):
    for grammar in grammars:
        lang = grammar["language"]
        root = out / Path(grammar["source"]["repository"]).stem
        if "patch" in grammar["source"]:
            root = patched_grammar(root, grammar, portable)
        if lang in ("typescript", "tsx", "php"):
            root /= lang
        for part in ("scanner", "parser"):
            path = root / "src" / (part + ".c")
            if lang == "swift" and part == "scanner":
                path = swift_scanner(path)
            if part == "parser" or path.exists():
                yield lang + "-" + part, path


if __name__ == "__main__":
    import argparse

    cli = argparse.ArgumentParser()
    cli.add_argument("--portable", action="store_true")
    args = cli.parse_args()
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        list(pool.map(checkout, sources))
        files = [("runtime", runtime / "src/lib.c"), *parser_sources(args.portable)]
        if args.portable:
            from portable import build_portable

            build_portable(files, runtime, out / "wasm")
        else:
            objects = list(pool.map(compile_source, files))
            archive = out / "libparsers.a"
            archive.unlink(missing_ok=True)
            subprocess.run(["ar", "rcs", archive, *objects], check=True)
            subprocess.run(["blood", "build", "-o", "build/worker"], check=True)
