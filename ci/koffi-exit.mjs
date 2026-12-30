// node koffi-only.mjs <package.json with koffi> <views> <workers>: no weivel code. 0 views is the control.
import { createRequire } from "node:module"; import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
if (isMainThread) {
  for (let i = 0; i < Number(process.argv[4]); i++) {
    const worker = new Worker(new URL(import.meta.url), { workerData: process.argv.slice(2) });
    await new Promise((resolve, reject) => worker.once("exit", resolve).once("error", reject));
    
  }
} else {
  const koffi = createRequire(workerData[0])("koffi"); const block = koffi.alloc("uint8_t", 64);
  for (let i = 0; i < Number(workerData[1]); i++) koffi.view(block, 64);
  globalThis.gc({ type: "minor" }); process.exit();
  // Young garbage alone from here, no call into koffi, until it is terminated: the next scavenge lets the views go.
  for (let kept = []; ; ) kept = Array.from({ length: 200 }, (_, i) => ({ i }));
}
