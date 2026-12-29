/**
 * Terminates one worker after another in the middle of a blocking call, lets every ten calls return together, and
 * prints as one line of JSON what the library counted and how much memory the process held after the first ten and at
 * the end.
 *
 * node|bun <this, bundled> <the worker, bundled> <standard> <addon> <workers> <characters of a text> <times each call is handed it>
 */
import { Worker } from "node:worker_threads";
import { Waits } from "../library/waits.ts";

const [workerBundle, standardPath, addonPath, workers, characters, copies] = process.argv.slice(2) as [string, string, string, string, string, string];
const together = 10;
const megabytes = (): number => Math.round(process.memoryUsage().rss / 1_048_576);

async function abandonedCall(waits: Waits, seed: number, waiting: number): Promise<void> {
  const worker = new Worker(workerBundle, { workerData: { standardPath, addonPath, characters: Number(characters), copies: Number(copies), seed } });
  await new Promise((resolve, reject) => worker.once("message", resolve).once("error", reject));
  await waits.waiting(waiting);
  await worker.terminate();
}

let returned = 0;
let changed = 0;
let first = 0;
for (let seed = 0; seed < Number(workers); seed += together) {
  const waits = new Waits();
  for (let at = 0; at < together; at++) {
    await abandonedCall(waits, seed + at, at + 1);
  }
  waits.openGate();
  await waits.returned(together);
  returned += waits.counts.returned;
  changed += waits.counts.changed;
  if (seed === 0) {
    first = megabytes();
  }
}
await new Promise((resolve) => setTimeout(resolve, 200));
process.stdout.write(`${JSON.stringify({ returned, changed, first, last: megabytes() })}\n`);
