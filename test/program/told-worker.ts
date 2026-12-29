/**
 * Terminates workers while the library calls what each handed in, and says as JSON how many of their calls returned and
 * what the library's own threads were answered.
 *
 * node|bun <this, bundled> <standard> <addon> <tell|ring|late|held|here> <workers>
 */
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { standardBlockingCalls } from "../../src/program/wire/blocking.ts";
import { loadStandard } from "../../src/standard/index.ts";
import { deskOf, Waits, type Desk, type Ear } from "../library/waits.ts";

/** Makes the calls of one worker; once `told` hears one, the worker is terminated. */
type Scene = (desk: Desk, told: Ear) => Promise<unknown>;

const withoutAnEnd = 1e9;
/** More than the few threads Node makes a blocking call on without the standard's pool. */
const calls = 6;

const scenes: Readonly<Record<string, Scene>> = {
  /** Calls tell a definition they were lent. */
  tell: async (desk, told) => Promise.all(Array.from({ length: calls }, () => desk.tell({ told, times: withoutAnEnd }))),
  /** Calls that were handed nothing tell one the library kept. */
  ring: async (desk, told) => {
    await desk.keep({ told });
    await Promise.all(Array.from({ length: calls }, () => desk.ring({ times: withoutAnEnd })));
  },
  /** A thread of the library's own tells one it kept, long after the worker ended. */
  late: async (desk, told) => {
    await desk.keep({ told });
    await desk.ring_alone({ times: 1 });
    told.hear({ value: 0 });
  },
  /** Calls wait for an event loop that never turns again. */
  held: async (desk, told) => {
    await desk.keep({ told });
    void Promise.all(Array.from({ length: calls }, () => desk.ring({ times: withoutAnEnd })));
    told.hear({ value: 0 });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  },
  /**
   * A call on the worker's own event loop tells one without an end, and others follow in the same turn only if the
   * worker outlived its end. Never many short ones: koffi aborts a process that enters it while its worker ends.
   */
  here: async (desk, told) => {
    await desk.keep({ told });
    const calledInOneTurn = [withoutAnEnd, 1, 1, 1].map((times) => desk.ring_here({ times }));
    await Promise.allSettled(calledInOneTurn);
  },
};

async function playsAScene(): Promise<void> {
  const [standardPath, addonPath, scene] = workerData as [string, string, string];
  const standard = loadStandard(standardPath);
  const { desk } = deskOf(standard, standardBlockingCalls(standard, addonPath));
  let isTold = false;
  const hear = (): void => {
    if (!isTold) {
      isTold = true;
      parentPort!.postMessage("told");
    }
  };
  await scenes[scene]!(desk, { hear });
}

async function endAWorker(paths: readonly string[]): Promise<void> {
  const worker = new Worker(fileURLToPath(import.meta.url), { workerData: paths });
  await new Promise((resolve, reject) => worker.once("message", resolve).once("error", reject));
  await worker.terminate();
}

async function endWorkers(): Promise<void> {
  const [standardPath, addonPath, scene, workers] = process.argv.slice(2) as [string, string, string, string];
  const waits = new Waits();
  for (let ended = 0; ended < Number(workers); ended++) {
    await endAWorker([standardPath, addonPath, scene]);
  }
  waits.openGate();
  if (scene === "late") {
    await waits.rungAlone(Number(workers));
  } else if (scene !== "here") {
    await waits.returned(Number(workers) * calls);
  }
  const { returned, rungAlone, refusedAlone } = waits.counts;
  writeSync(1, JSON.stringify({ returned, rungAlone, refusedAlone }));
}

await (isMainThread ? endWorkers() : playsAScene());
