import { MessageChannel, Worker } from "node:worker_threads";
import { failedRunExit } from "./model.js";

/** How far a run is, told to whoever bounds its end. */
export interface RunProgress {
  /** The run left its plan and ends, by a stop request or by itself. */
  leaves(): void;
  /** What the run waits on that may never end, one line such as `<manifest> has not left`, or nothing any more. */
  waitsOn(holding: string | undefined): void;
  /** `stop` answered, or never will, as when the run did not start, and the run ends with `exit`. */
  stopped(exit: number): void;
}

/** What saying why the process ends, and writing out its streams, may take before it ends without. */
const lastWordsMilliseconds = 1000;

/** How long the program's own thread has to take the end over before the worker says why itself. */
const ownWordsMilliseconds = 200;

/** How often the time is read, and the most one reading may add to it beside the wait itself. */
const stepMilliseconds = 100;
const longestStepMilliseconds = 1000;

/** Writes the line it was handed, in a worker of its own, since a write to a pipe nobody reads may never return. */
const tellingWorkerSource = `
  require("node:fs").writeSync(2, require("node:worker_threads").workerData);
`;

/**
 * Counts the bound, tells the program's thread that it is over, and ends the process when that thread did not.
 *
 * @implNote A worker is held by nothing the program's thread does. It cannot call `process.exit` for the whole process,
 * so it kills it, which on every platform ends it wherever its threads are. Node has no clock that stands still while
 * the machine sleeps on every platform, so the time is added up in steps, a sleep counting as one step at most.
 */
const endingWorkerSource = `
  const { Worker, parentPort, receiveMessageOnPort, workerData } = require("node:worker_threads");
  const { bound, holds, isTold, opening, lastWordsMilliseconds, ownWordsMilliseconds, stepMilliseconds, longestStepMilliseconds } = workerData;
  const never = new Int32Array(new SharedArrayBuffer(4));
  const waitAwake = (milliseconds) => {
    let left = milliseconds;
    let read = performance.now();
    while (left > 0) {
      Atomics.wait(never, 0, 0, Math.min(left, stepMilliseconds));
      const now = performance.now();
      left -= Math.min(now - read, longestStepMilliseconds);
      read = now;
    }
  };
  waitAwake(bound);
  parentPort.postMessage("over");
  waitAwake(ownWordsMilliseconds);
  if (Atomics.load(isTold, 0) === 0) {
    let held = "";
    for (let next = receiveMessageOnPort(holds); next !== undefined; next = receiveMessageOnPort(holds)) {
      held = next.message;
    }
    new Worker(${JSON.stringify(tellingWorkerSource)}, { eval: true, execArgv: [], workerData: opening + held + "\\n" });
  }
  waitAwake(lastWordsMilliseconds - ownWordsMilliseconds);
  process.kill(process.pid, "SIGKILL");
`;

/** Settles once everything written to `stream` was handed over, or it can take no more. */
function writtenOut(stream: NodeJS.WriteStream): Promise<void> {
  if (stream.destroyed || stream.writableEnded) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    stream.once("error", () => resolve());
    stream.write("", () => resolve());
  });
}

/** The kinds of what still keeps Node's event loop going, each named once. */
function stillOpen(): string {
  return [...new Set(process.getActiveResourcesInfo())].join(", ");
}

/**
 * The bounded end of the command line's process: once its run was asked to end or left its plan, the process ends
 * within `milliseconds`, whatever a plugin holds or left open.
 *
 * @implNote Nothing here keeps the process: Node ends it before, as soon as nothing is open.
 */
export class BoundedEnd implements RunProgress {
  readonly #milliseconds: number;
  readonly #holds = new MessageChannel();
  readonly #isTold = new Int32Array(new SharedArrayBuffer(4));
  /** What is said while the run waits on nothing it named. */
  #stage = "the run is still at its plan";
  #held = this.#stage;
  #exit: number | undefined;
  #hasBegun = false;

  constructor(milliseconds: number) {
    this.#milliseconds = milliseconds;
    this.#holds.port1.unref();
    this.#holds.port2.unref();
  }

  /** Starts the time, once; a later call changes nothing. */
  begin(): void {
    if (this.#hasBegun) {
      return;
    }
    this.#hasBegun = true;
    try {
      this.#startTheWorker();
    } catch (error) {
      this.#boundWithoutAWorker(error);
    }
  }

  leaves(): void {
    this.begin();
    if (this.#exit === undefined) {
      this.#stage = "its plugins left, but the run did not end";
      this.#hold(this.#stage);
    }
  }

  waitsOn(holding: string | undefined): void {
    this.#hold(holding ?? this.#stage);
  }

  stopped(exit: number): void {
    this.begin();
    this.#exit = exit;
    this.#hold("the run ended, but something a plugin or a library left holds the process");
  }

  get #opening(): string {
    return `weivel-host: the run did not end within ${this.#milliseconds} milliseconds, so its process is ended: `;
  }

  /** Keeps what holds the process, for this thread and for the worker, which reads it once this thread cannot. */
  #hold(held: string): void {
    this.#held = held;
    this.#holds.port1.postMessage(held);
  }

  #startTheWorker(): void {
    this.#hold(this.#held);
    const holds = this.#holds.port2;
    new Worker(endingWorkerSource, {
      eval: true,
      execArgv: [],
      workerData: {
        bound: this.#milliseconds,
        holds,
        isTold: this.#isTold,
        opening: this.#opening,
        lastWordsMilliseconds,
        ownWordsMilliseconds,
        stepMilliseconds,
        longestStepMilliseconds,
      },
      transferList: [holds],
    })
      .on("message", () => void this.#endTheProcess())
      .on("error", (error) => this.#boundWithoutAWorker(error))
      .unref();
  }

  /** The bound of a process Node lets start no worker, which a plugin that holds the program's thread holds up. */
  #boundWithoutAWorker(error: unknown): void {
    console.error("weivel-host: a plugin that holds the program's thread will not be ended, as no worker runs:", error);
    setTimeout(() => void this.#endTheProcess(), this.#milliseconds).unref();
  }

  async #endTheProcess(): Promise<void> {
    Atomics.store(this.#isTold, 0, 1);
    const open = stillOpen();
    process.stderr.write(`${this.#opening}${this.#held}${open === "" ? "" : ` (open: ${open})`}\n`);
    await Promise.all([writtenOut(process.stdout), writtenOut(process.stderr)]);
    process.exit(this.#exit ?? failedRunExit);
  }
}
