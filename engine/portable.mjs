// The portable Blood worker has no filesystem, network or process bindings.
// Only immutable source text and the selected grammar cross this boundary.
import {parentPort, workerData} from "node:worker_threads";

const {module, files} = workerData;
const rows = [];
let findings = [],
  source,
  events = 0;
function denied() {
  throw new Error("Unexpected Blood runtime operation");
}
const {memory, main} = new WebAssembly.Instance(module, {
  wasi_snapshot_preview1: {fd_close: denied, fd_seek: denied, fd_write: denied, proc_exit: denied},
  scan: {
    next(ptr) {
      const file = files[rows.length];
      if (!file) return -1;
      const name = file.language === "csharp" ? "c_sharp" : file.language;
      if (!/^[a-z_]{1,31}$/.test(name)) throw new Error("Invalid Blood grammar");
      Buffer.from(memory.buffer).write(name + "\0", ptr);
      source = file.source;
      return Buffer.byteLength(source);
    },
    copy(ptr) {
      Buffer.from(memory.buffer).write(source, ptr);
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
if (main(0, 0, 0) !== 0 || rows.length !== files.length || findings.length) throw new Error("Incomplete Blood scan");
parentPort.postMessage(rows);
