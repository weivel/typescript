/**
 * Terminates a worker in the middle of blocking calls that keep telling a definition the worker handed in, and says
 * `survived` once they had time to tell it again. A worker so held may never end, so the process then kills itself.
 *
 * node|bun <this, bundled> <standard> <addon>
 */
import { writeSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { standardBlockingCalls } from "../../src/program/wire/blocking.ts";
import { loadStandard } from "../../src/standard/index.ts";
import { deskOf } from "../library/waits.ts";

const withoutAnEnd = 1e9;
/** More than the few threads Node makes such calls on. */
const calls = 6;

function tellWithoutAnEnd(standardPath: string, addonPath: string): void {
  const standard = loadStandard(standardPath);
  const { desk } = deskOf(standard, standardBlockingCalls(standard, addonPath));
  let isTold = false;
  const hear = (): void => {
    if (!isTold) {
      isTold = true;
      parentPort!.postMessage("told");
    }
  };
  for (let made = 0; made < calls; made++) {
    void desk.tell({ told: { hear }, times: withoutAnEnd });
  }
}

if (isMainThread) {
  const worker = new Worker(fileURLToPath(import.meta.url), { workerData: process.argv.slice(2) });
  await new Promise((resolve, reject) => worker.once("message", resolve).once("error", reject));
  void worker.terminate();
  await pause(300);
  writeSync(1, "survived\n");
  process.kill(process.pid, "SIGKILL");
} else {
  const [standardPath, addonPath] = workerData as [string, string];
  tellWithoutAnEnd(standardPath, addonPath);
}
