import { existsSync } from "node:fs";
import { MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import { failedRunExit } from "./model.js";
import { defaultWireAddonPath, loadWireAddon, type WireAddonModule } from "./wire/addon.js";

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

/** How often the worker looks whether the process was asked to end. */
const pollMilliseconds = 20;

/** The most the time between two looks counts, so that a sleep of the machine counts as no more. */
const longestStepMilliseconds = 1000;

/** Why the process is ended: its time is over, or a terminate signal came once its run had ended. */
type Cause = "bound" | "asked";

/** What the program's thread and the worker share, each a 32-bit integer of one shared memory. */
const shared = { hasBegun: 0, hasStopped: 1, exit: 2, isTold: 3, signalsUntilStopped: 4 } as const;
const sharedCount = Object.keys(shared).length;

interface EndingWorkerData {
  readonly addonPath: string;
  readonly memory: Int32Array;
  readonly shared: typeof shared;
  /** Where the program's thread puts what holds the process, the last text the one that holds it now. */
  readonly holds: MessagePort;
  readonly openings: Record<Cause, string>;
  readonly bound: number;
  readonly failedRunExit: number;
  readonly lastWordsMilliseconds: number;
  readonly ownWordsMilliseconds: number;
  readonly pollMilliseconds: number;
  readonly longestStepMilliseconds: number;
}

/**
 * Counts the bound from the first terminate signal or the run's own leaving, cut short by a signal that comes once the
 * run has ended, tells the program's thread that it is over, and ends the process when that thread did not.
 *
 * @implNote A worker is held by nothing the program's thread does, and reads the signals the addon counts, since Node
 * hears them on that thread alone. It ends the process through the addon: `process.exit` of a worker ends the worker.
 * Node has no clock that stands still while the machine sleeps on every platform, so the time is added up in steps.
 */
const endingWorkerSource = `
  const { parentPort, receiveMessageOnPort, workerData } = require("node:worker_threads");
  const { addonPath, memory, shared, holds, openings, bound, failedRunExit, lastWordsMilliseconds, ownWordsMilliseconds, pollMilliseconds, longestStepMilliseconds } = workerData;
  const addon = require(addonPath);
  const never = new Int32Array(new SharedArrayBuffer(4));
  const pause = (milliseconds) => Atomics.wait(never, 0, 0, milliseconds);
  const isAskedAfterTheRun = () =>
    Atomics.load(memory, shared.hasStopped) === 1 && Atomics.load(memory, shared.signalsUntilStopped) !== addon.terminateSignals();
  const waitAwake = (milliseconds, isDone = () => false) => {
    let left = milliseconds;
    let read = performance.now();
    while (left > 0 && !isDone()) {
      pause(Math.min(left, pollMilliseconds));
      const now = performance.now();
      left -= Math.min(now - read, longestStepMilliseconds);
      read = now;
    }
  };
  const lastHeld = () => {
    let held = "";
    for (let next = receiveMessageOnPort(holds); next !== undefined; next = receiveMessageOnPort(holds)) {
      held = next.message;
    }
    return held;
  };
  addon.getReadyToSay();
  while (Atomics.load(memory, shared.hasBegun) === 0 && addon.terminateSignals() === 0) {
    pause(pollMilliseconds);
  }
  waitAwake(bound, isAskedAfterTheRun);
  const cause = isAskedAfterTheRun() ? "asked" : "bound";
  parentPort.postMessage(cause);
  waitAwake(ownWordsMilliseconds);
  if (Atomics.compareExchange(memory, shared.isTold, 0, 1) === 0) {
    addon.say(openings[cause] + lastHeld() + "\\n");
  }
  waitAwake(lastWordsMilliseconds - ownWordsMilliseconds, () => addon.hasSaid());
  addon.endProcess(Atomics.load(memory, shared.hasStopped) === 1 ? Atomics.load(memory, shared.exit) : failedRunExit);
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
 * within `milliseconds`, whatever a plugin holds or left open, and at once when it is asked again after its run.
 *
 * Without the addon, or where Node starts no worker, only the program's own thread ends it, so a plugin that holds that
 * thread is not ended.
 *
 * @implNote Nothing here keeps the process: Node ends it before, as soon as nothing is open.
 */
export class BoundedEnd implements RunProgress {
  readonly #milliseconds: number;
  readonly #addon: WireAddonModule | undefined;
  readonly #holds = new MessageChannel();
  readonly #memory = new Int32Array(new SharedArrayBuffer(sharedCount * Int32Array.BYTES_PER_ELEMENT));
  /** What is said while the run waits on nothing it named. */
  #stage = "the run is still at its plan";
  #held = this.#stage;
  #exit: number | undefined;
  #hasBegun = false;
  #hasWorker = false;

  /** Has the worker ready before a plugin can hold this thread. Made once this thread listens for the terminate signals. */
  constructor(milliseconds: number, addonPath: string = defaultWireAddonPath()) {
    this.#milliseconds = milliseconds;
    this.#holds.port1.unref();
    this.#holds.port2.unref();
    this.#addon = existsSync(addonPath) ? loadWireAddon(addonPath) : undefined;
    this.#hold(this.#stage);
    if (this.#addon !== undefined) {
      this.#hearTheSignals(this.#addon);
      this.#startTheWorker(addonPath);
    }
  }

  /** A terminate signal came: the time starts, or, once the run has ended, is over. */
  request(): void {
    this.begin();
    if (!this.#hasWorker && this.#exit !== undefined) {
      void this.#endTheProcess("asked");
    }
  }

  /** Starts the time, once; a later call changes nothing. */
  begin(): void {
    if (this.#hasBegun) {
      return;
    }
    this.#hasBegun = true;
    Atomics.store(this.#memory, shared.hasBegun, 1);
    if (!this.#hasWorker) {
      this.#boundWithoutAWorker();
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
    Atomics.store(this.#memory, shared.exit, exit);
    Atomics.store(this.#memory, shared.signalsUntilStopped, this.#addon?.terminateSignals() ?? 0);
    Atomics.store(this.#memory, shared.hasStopped, 1);
  }

  get #openings(): Record<Cause, string> {
    return {
      bound: `weivel-host: the run did not end within ${this.#milliseconds} milliseconds, so its process is ended: `,
      asked: "weivel-host: asked to end after its run, so its process is ended: ",
    };
  }

  /** Keeps what holds the process, for this thread and for the worker, which reads it once this thread cannot. */
  #hold(held: string): void {
    this.#held = held;
    this.#holds.port1.postMessage(held);
  }

  #hearTheSignals(addon: WireAddonModule): void {
    if (!addon.hearTerminateSignals()) {
      console.error("weivel-host: a terminate signal goes unheard while a plugin holds the program's thread, as it could not be hooked");
    }
  }

  #startTheWorker(addonPath: string): void {
    const holds = this.#holds.port2;
    const workerData: EndingWorkerData = {
      addonPath,
      memory: this.#memory,
      shared,
      holds,
      openings: this.#openings,
      bound: this.#milliseconds,
      failedRunExit,
      lastWordsMilliseconds,
      ownWordsMilliseconds,
      pollMilliseconds,
      longestStepMilliseconds,
    };
    try {
      new Worker(endingWorkerSource, { eval: true, execArgv: [], workerData, transferList: [holds] })
        .on("message", (cause: Cause) => void this.#endTheProcess(cause))
        .on("error", (error) => this.#loseTheWorker(error))
        .unref();
      this.#hasWorker = true;
    } catch (error) {
      this.#loseTheWorker(error);
    }
  }

  #loseTheWorker(error: unknown): void {
    console.error("weivel-host: a plugin that holds the program's thread will not be ended, as no worker runs:", error);
    this.#hasWorker = false;
    if (this.#hasBegun) {
      this.#boundWithoutAWorker();
    }
  }

  #boundWithoutAWorker(): void {
    setTimeout(() => void this.#endTheProcess("bound"), this.#milliseconds).unref();
  }

  /** Ends the process from this thread, unless the worker has begun to, which found this thread held. */
  async #endTheProcess(cause: Cause): Promise<void> {
    if (Atomics.compareExchange(this.#memory, shared.isTold, 0, 1) !== 0) {
      return;
    }
    const open = stillOpen();
    process.stderr.write(`${this.#openings[cause]}${this.#held}${open === "" ? "" : ` (open: ${open})`}\n`);
    await Promise.all([writtenOut(process.stdout), writtenOut(process.stderr)]);
    process.exit(this.#exit ?? failedRunExit);
  }
}
