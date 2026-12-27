"""Build the packaged wasm32-wasi worker from the same inputs as build.py."""

from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess


def swift_parser(source):
    # Clang 19 exhausts memory lowering this pinned lexer's giant switch.
    # Split only the dispatch. Each helper executes one original state, preserving
    # ACCEPT_TOKEN across advances and resetting skip on every transition.
    start = source.index("static bool ts_lex(")
    first = source.index("    case 0:", start)
    end = source.index("    default:", first)
    modes = source.index("static const TSLexMode", end)
    cases = re.split(r"(?=^    case \d+:)", source[first:end], flags=re.M)[1:]
    if len(cases) != 2039 or not all(
        case.startswith(f"    case {i}:") and "END_STATE();" in case
        for i, case in enumerate(cases)
    ):
        raise ValueError("Unexpected Swift lexer, inspect the generated parser")
    code = ["#undef END_STATE\n#define END_STATE() return result ? -1 : -2;\n"]
    dispatch = []
    for i in range(0, len(cases), 128):
        name = f"ts_lex_part_{i}"
        code.append(f"""static __attribute__((noinline)) int {name}(TSLexer *lexer, TSStateId state, bool *matched) {{
  bool result=*matched, skip=false;
  int32_t lookahead=lexer->lookahead;
  bool eof = lexer->eof(lexer);
  switch (state) {{
{''.join(cases[i:i + 128])}  default: return -2;
  }}
next_state:
  *matched=result;
  lexer->advance(lexer,skip);
  return state;
}}
""")
        dispatch.append(f"case {i // 128}: next={name}(lexer,state,&matched);break;")
    code.append("""static bool ts_lex(TSLexer *lexer, TSStateId state) {
 bool matched=false;
 for (;;) {
  int next;
  switch (state / 128) {
""" + "\n".join(dispatch) + """  default: return false;
  }
  if(next<0) return next == -1;
  state=next;
 }
}
""")
    return source[:start] + "".join(code) + source[modes:]


def build_reference(dest, grammar):
    # A standalone position-independent grammar uses the host's memory
    # and imports, unlike the self-contained portable Blood worker.
    root = Path(os.environ.get("WASI_SYSROOT", "/usr"))
    target = Path("..") / grammar["file"]
    subprocess.run([
        os.environ.get("BLOOD_CC", "clang-19"), "--target=wasm32-wasi",
        f"--sysroot={root}", f"-B{root}/lib/llvm-19/bin", "-fPIC", "-Os",
        "-I", dest / "src", "-shared", "-nostdlib", "-fvisibility=hidden",
        "-Wl,--no-entry,--allow-undefined,--strip-all,--export=tree_sitter_" + grammar["language"],
        *sorted((dest / "src").glob("*.c")), "-o", target,
    ], check=True)
    if sha256(target.read_bytes()).hexdigest() != grammar["sha256"]:
        raise ValueError(f"Review regenerated {target} and update grammar.lock.json")


def build_portable(files, runtime, out):
    version = subprocess.check_output(["blood", "--version"], text=True).strip()
    if not version.startswith("blood 0.0.24 "):
        raise ValueError("Expected Blood 0.0.24")
    root = Path(os.environ.get("WASI_SYSROOT", "/usr"))
    cc = [os.environ.get("BLOOD_CC", "clang-19"), "--target=wasm32-wasi",
          f"--sysroot={root}", f"-B{root}/lib/llvm-19/bin", "-O2", "-std=gnu11", "-fno-ident"]
    out.mkdir(exist_ok=True)
    ir = out / "ir"
    if ir.exists():
        shutil.rmtree(ir)
    subprocess.run(["blood", "build", "--target", "wasm32-wasi", "--emit", "ir", "-o", ir], check=True)
    # Compile the shared Blood rules and runtime once. Link each parser
    # separately so scanning one language never loads the others' tables.
    files.extend((p.name, p) for p in sorted(ir.glob("*.ll")))
    common = []
    grammars = {}
    for name, path in files:
        flags = ["-I", runtime / "include", "-I", path.parent]
        if name == "swift-parser":
            source = swift_parser(path.read_text())
            path = out / "swift-parser.c"
            path.write_text(source)
        elif name == "swift-scanner":
            flags.extend(["-Os", "-I", path.parent / "tree-sitter-swift/src"])
        obj = out / (name + ".o")
        subprocess.run([*cc, *flags, "-c", path, "-o", obj], check=True)
        if name == "runtime" or path.suffix == ".ll":
            common.append(obj)
        else:
            lang = name.rsplit("-", 1)[0].replace("-", "_")
            grammars.setdefault(lang, []).append(obj)

    assets = Path("wasm")
    assets.mkdir(exist_ok=True)
    modules = {}
    for lang, objects in grammars.items():
        adapter = out / "tree.o"
        subprocess.run([*cc, "-I", runtime / "include", f"-DGRAMMARS(X)=X({lang})",
                        "-c", "tree.c", "-o", adapter], check=True)
        module = out / (lang + ".wasm")
        subprocess.run([*cc, "-nostartfiles",
                        "-Wl,--no-entry,--export=main,--export-memory,-z,stack-size=4194304,--strip-all",
                        *common, adapter, *objects, "-o", module], check=True)
        key = lang.replace("_", "")
        asset = assets / (key + ".wasm.br")
        subprocess.run(["node", "--input-type=module", "-e", """
import {readFileSync, writeFileSync} from "node:fs";
import {brotliCompressSync, constants} from "node:zlib";
writeFileSync(process.argv[2], brotliCompressSync(readFileSync(process.argv[1]),
  {params: {[constants.BROTLI_PARAM_QUALITY]: 9}}));
""", module, asset], check=True)
        modules[key] = sha256(asset.read_bytes()).hexdigest()
    inputs = [Path("../grammar.lock.json"), Path("build.py"), Path("portable.py"),
              Path("tree.c"), *sorted(Path("patches").glob("*.patch")), *sorted(Path(".").glob("*.blood"))]
    lock = {"compiler": version, "modules": modules,
            "inputs": {str(p): sha256(p.read_text().encode()).hexdigest() for p in inputs}}
    Path("blood.lock.json").write_text(json.dumps(lock, indent=2) + "\n")
