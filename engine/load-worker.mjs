import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {promisify} from "node:util";
import {brotliDecompress} from "node:zlib";

let compiled;
async function compile() {
  const lock = JSON.parse(await readFile(new URL("./blood.lock.json", import.meta.url), "utf8"));
  const compressed = await readFile(new URL("./worker.wasm.br", import.meta.url));
  if (createHash("sha256").update(compressed).digest("hex") !== lock.sha256)
    throw new Error("Blood worker digest mismatch");
  const bytes = await promisify(brotliDecompress)(compressed, {maxOutputLength: 32 * 1024 * 1024});
  return WebAssembly.compile(bytes);
}

// A WebAssembly.Module can be shared across threads. It holds no instance
// memory, parser state, captured source or per-request cancellation state.
export function loadBloodModule() {
  return (compiled ??= compile().catch((error) => {
    compiled = undefined;
    throw error;
  }));
}
