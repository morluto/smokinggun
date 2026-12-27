// The portable Blood worker has no filesystem, network or process bindings.
// Only immutable source text and the selected grammar cross this boundary.
import {parentPort, workerData} from "node:worker_threads";

const {module, language, bytes, lengths} = workerData;
const name = language === "csharp" ? "c_sharp" : language;
const rows = [];
let findings = [],
  offset = 0,
  events = 0;
function denied() {
  throw new Error("Unexpected Blood runtime operation");
}
const {memory, main} = new WebAssembly.Instance(module, {
  wasi_snapshot_preview1: {fd_close: denied, fd_seek: denied, fd_write: denied, proc_exit: denied},
  scan: {
    next(ptr) {
      if (rows.length === lengths.length) return -1;
      Buffer.from(memory.buffer).write(name + "\0", ptr);
      return lengths[rows.length];
    },
    copy(ptr) {
      const end = offset + lengths[rows.length];
      new Uint8Array(memory.buffer, ptr, end - offset).set(bytes.subarray(offset, end));
      offset = end;
    },
    record(rule, value) {
      if (!rule) {
        rows.push({status: value, findings});
        findings = [];
      } else {
        if (++events > 8388608) throw new Error("Blood worker output too large");
        findings.push(rule, value);
      }
    },
  },
}).exports;
if (main(0, 0, 0) !== 0 || offset !== bytes.length || rows.length !== lengths.length || findings.length)
  throw new Error("Incomplete Blood scan");
parentPort.postMessage(rows);
