import {Worker} from "node:worker_threads";
import {groupByteLimit} from "./call-groups.mjs";

// The compiler and graph traversal are synchronous. Keep them off the host
// event loop so a timer or a session close can interrupt either phase.
export class CallWorker {
  #worker;
  #known = new WeakSet();
  #timer;
  #pending;
  #compiledBytes = 0;

  #start() {
    const worker = new Worker(new URL("./call-worker.mjs", import.meta.url), {execArgv: []});
    const fail = (error) => {
      if (worker !== this.#worker) return;
      this.#pending?.reject(error);
      this.close();
    };
    worker.on("message", (result) => {
      if (worker === this.#worker) this.#pending?.resolve(result);
    });
    worker.once("error", fail);
    worker.once("messageerror", fail);
    worker.once("exit", (code) => fail(new Error("Call worker exited without a result (" + code + ")")));
    return worker;
  }

  close() {
    clearTimeout(this.#timer);
    const stopped = this.#worker?.terminate();
    this.#worker = undefined;
    this.#compiledBytes = 0;
    this.#known = new WeakSet();
    return stopped;
  }

  async run(groups, cache, stats, signal) {
    signal.throwIfAborted();
    clearTimeout(this.#timer);
    const next = new WeakSet();
    let bytes = 0;
    // Retain a prefix across groups. A large Python snapshot still needs all
    // its files in one graph, but the tail need not evict earlier bindings.
    const request = groups.map(({python, files}) => {
      let retain = 0;
      const inputs = files.map((file) => {
        const entry = cache.get(file.path);
        bytes += entry.bytes;
        if (bytes <= groupByteLimit) {
          retain++;
          next.add(entry);
        }
        if (!python) this.#compiledBytes += entry.bytes;
        if (this.#known.has(entry)) return file.path;
        stats.graphTransfers++;
        stats.graphBytes += entry.bytes;
        return python ? file : {path: file.path, text: file.source};
      });
      return {python, files: inputs, retain};
    });
    const worker = (this.#worker ??= this.#start());
    worker.ref();
    const abort = () => this.#pending.reject(signal.reason);
    try {
      const results = await new Promise((resolve, reject) => {
        this.#pending = {resolve, reject};
        signal.addEventListener("abort", abort, {once: true});
        worker.postMessage(request);
      });
      // Also recycle after a partition's worth of JS/TS recompilation to
      // release accumulated compiler heaps.
      if (this.#compiledBytes >= groupByteLimit || !request.some((group) => group.retain)) await this.close();
      else {
        this.#known = next;
        worker.unref();
        this.#timer = setTimeout(() => this.close(), 30000);
        this.#timer.unref();
      }
      return results;
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
      this.#pending = undefined;
    }
  }
}
