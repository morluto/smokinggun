import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {promisify} from "node:util";
import {brotliDecompress} from "node:zlib";

const compiled = new Map();
async function compile(language) {
  const lock = JSON.parse(await readFile(new URL("./blood.lock.json", import.meta.url), "utf8"));
  if (!/^[a-z]+$/.test(language) || !Object.hasOwn(lock.modules, language)) throw new Error("Unknown Blood grammar");
  const compressed = await readFile(new URL(`./wasm/${language}.wasm.br`, import.meta.url));
  if (createHash("sha256").update(compressed).digest("hex") !== lock.modules[language])
    throw new Error("Blood worker digest mismatch for " + language);
  const bytes = await promisify(brotliDecompress)(compressed, {maxOutputLength: 8 * 1024 * 1024});
  return WebAssembly.compile(bytes);
}

// Share only the compiled grammar. Each thread owns its parser and memory.
export function loadBloodModule(language) {
  if (!compiled.has(language)) {
    compiled.set(
      language,
      compile(language).catch((error) => {
        compiled.delete(language);
        throw error;
      }),
    );
  }
  return compiled.get(language);
}
