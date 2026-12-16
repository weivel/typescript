import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const [workerBundle, standardPath, addonPath, probePath] = process.argv.slice(2) as [string, string, string, string];
for (let round = 0; round < 4; round++) {
  const worker = new Worker(workerBundle, { workerData: { standardPath, addonPath, probePath } });
  await new Promise((resolve, reject) => worker.once("message", resolve).once("error", reject));
  await worker.terminate();
  await new Promise((resolve) => setTimeout(resolve, 300));
}
await new Promise((resolve) => setTimeout(resolve, 1_000));
process.stdout.write(`${fileURLToPath(import.meta.url)} ended\n`);
