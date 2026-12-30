import { connect } from "node:net";
import { Worker } from "node:worker_threads";

const deafListener = `
const { createServer } = require("node:net");
const { parentPort, workerData } = require("node:worker_threads");
const server = createServer().listen({ path: workerData, backlog: 1 }, () => {
  parentPort.postMessage("listens");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
`;

const quietMilliseconds = 300;

/** Whether one more connection got through to `at` in good time. */
function getsThrough(at: string, closings: (() => unknown)[]): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(at);
    closings.push(() => socket.destroy());
    socket.once("connect", () => resolve(true));
    socket.on("error", () => resolve(false));
    setTimeout(() => resolve(false), quietMilliseconds);
  });
}

/**
 * Has a listener at `at` that takes nobody more, so a connect waits there.
 *
 * @implNote On Windows its pipe has to keep as many instances as the wire's own listener, since the wire takes one of
 * fewer for what a closed listener left.
 */
export async function fillsAnEndpoint(at: string): Promise<{ stops(): Promise<unknown> }> {
  const closings: (() => unknown)[] = [];
  const worker = new Worker(deafListener, { eval: true, workerData: at, env: { ...process.env, NODE_PENDING_PIPE_INSTANCES: "32" } });
  closings.push(() => worker.terminate());
  await new Promise((resolve) => worker.once("message", resolve));
  while (await getsThrough(at, closings)) {}
  return { stops: () => Promise.all(closings.splice(0).map((close) => close())) };
}
