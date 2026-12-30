import { connect } from "node:net";
import { Worker } from "node:worker_threads";
import koffi from "koffi";

export interface FilledEndpoint {
  stops(): Promise<unknown>;
}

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

async function fillsASocket(at: string): Promise<FilledEndpoint> {
  const closings: (() => unknown)[] = [];
  const worker = new Worker(deafListener, { eval: true, workerData: at });
  closings.push(() => worker.terminate());
  await new Promise((resolve) => worker.once("message", resolve));
  while (await getsThrough(at, closings)) {}
  return { stops: () => Promise.all(closings.splice(0).map((close) => close())) };
}

/** As many instances as the wire's own listener keeps, since the wire takes a pipe of fewer for what a closed one left. */
const pipeInstances = 32;
const duplex = 3;
const readAndWrite = 0xc0000000;
const openExisting = 3;
const invalidHandle = -1n;

function fillsAPipe(at: string): FilledEndpoint {
  const kernel = koffi.load("kernel32.dll");
  const createPipe = kernel.func("intptr_t __stdcall CreateNamedPipeW(str16 name, uint32_t access, uint32_t mode, uint32_t instances, uint32_t out, uint32_t in, uint32_t wait, void *security)");
  const openFile = kernel.func("intptr_t __stdcall CreateFileW(str16 name, uint32_t access, uint32_t share, void *security, uint32_t creation, uint32_t flags, intptr_t from)");
  const closeHandle = kernel.func("int __stdcall CloseHandle(intptr_t handle)");
  const handles = [
    ...Array.from({ length: pipeInstances }, () => createPipe(at, duplex, 0, pipeInstances, 512, 512, 0, null) as number | bigint),
    ...Array.from({ length: pipeInstances }, () => openFile(at, readAndWrite, 0, null, openExisting, 0, 0) as number | bigint),
  ];
  const stops = async (): Promise<void> => {
    handles.splice(0).forEach((handle) => closeHandle(handle));
    kernel.unload();
  };
  if (handles.some((handle) => BigInt(handle) === invalidHandle)) {
    void stops();
    throw new Error(`The pipe ${at} could not be filled`);
  }
  return { stops };
}

/** Has a listener at `at` that takes nobody more, so a connect waits there. */
export async function fillsAnEndpoint(at: string): Promise<FilledEndpoint> {
  return process.platform === "win32" ? fillsAPipe(at) : fillsASocket(at);
}
