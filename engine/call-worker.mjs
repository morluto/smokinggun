import {parentPort, workerData} from "node:worker_threads";
import {analyzeCalls} from "./calls.mjs";

parentPort.postMessage(analyzeCalls(workerData));
