import { existsSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { messageOf } from "../host/activation-failure.js";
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

/** What counts the time and ends the process once it is over. */
interface EndClock {
  /**
   * Whether Node's listeners come off once the run stopped, as the clock hears the signals itself.
   *
   * @implNote On POSIX Node gives a signal back to the platform when its last listener goes, which it does to every
   * listener while it ends, and the platform then ends the process without the run's code: so they go first, and the
   * clock takes the signals in the same turn. On Windows the addon keeps them from Node as they are, and libuv fails
   * when a listener goes inside its own callback while another signal arrives.
   */
  readonly takesSignals: boolean;
  /** A terminate signal came: the time starts, or, once the run has ended, is over. */
  asked(): void;
  /** Starts the time, once; a later call changes nothing. */
  begin(): void;
  /** What is said to hold the process from now on. */
  hold(held: string): void;
  stopped(exit: number): void;
}

/** What this thread may take to write out what it still holds before the process ends without. */
const lastWordsMilliseconds = 1000;

const runsInBun = "bun" in process.versions;

/**
 * Settles once everything written to `stream` was handed over, or it can take no more.
 *
 * @implNote Bun 1.4.4 answers an empty write while what was written before still waits for its reader, so there the
 * stream is ended, which leaves its descriptor open for the addon's last words. In Node that would shut the pipe.
 */
function writtenOut(stream: NodeJS.WriteStream): Promise<void> {
  if (stream.destroyed || stream.writableFinished) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    stream.on("error", () => resolve());
    if (runsInBun || stream.writableEnded) {
      stream.end(() => resolve());
    } else {
      stream.write("", () => resolve());
    }
  });
}

async function everythingWrittenOut(): Promise<void> {
  await Promise.all([writtenOut(process.stdout), writtenOut(process.stderr)]);
}

/** The kinds of what still keeps Node's event loop going, each named once. */
function stillOpen(): string {
  return [...new Set(process.getActiveResourcesInfo())].join(", ");
}

/**
 * The clock of the addon's own thread, which nothing a plugin does on this thread holds up, or undefined where it does
 * not run. This thread only answers it, when it is free, what is still open and that all it wrote has left the process.
 */
function addonClock(addon: WireAddonModule, milliseconds: number): EndClock | undefined {
  const answer = (): void => {
    addon.sayStillOpen(stillOpen());
    void everythingWrittenOut().then(() => addon.writtenOut());
  };
  if (!addon.hearTerminateSignals() || !addon.boundTheEnd(milliseconds, failedRunExit, answer)) {
    return undefined;
  }
  return {
    takesSignals: process.platform !== "win32",
    asked: () => addon.beginTheEnd(),
    begin: () => addon.beginTheEnd(),
    hold: (held) => addon.holdTheEnd(held),
    stopped: (exit) => addon.stopTheRun(exit),
  };
}

/** The clock of the program's own thread, which ends the process only when no plugin holds that thread. */
class OwnThreadClock implements EndClock {
  readonly takesSignals = false;
  readonly #milliseconds: number;
  #held = "";
  #exit: number | undefined;
  #hasBegun = false;
  #isEnding = false;

  constructor(milliseconds: number) {
    this.#milliseconds = milliseconds;
  }

  asked(): void {
    this.begin();
    if (this.#exit !== undefined) {
      void this.#endTheProcess("asked to end after its run");
    }
  }

  begin(): void {
    if (this.#hasBegun) {
      return;
    }
    this.#hasBegun = true;
    setTimeout(() => void this.#endTheProcess(`the run did not end within ${this.#milliseconds} milliseconds`), this.#milliseconds).unref();
  }

  hold(held: string): void {
    this.#held = held;
  }

  stopped(exit: number): void {
    this.#exit = exit;
  }

  async #endTheProcess(why: string): Promise<void> {
    if (this.#isEnding) {
      return;
    }
    this.#isEnding = true;
    const open = stillOpen();
    process.stderr.write(`weivel-host: ${why}, so its process is ended: ${this.#held}${open === "" ? "" : ` (open: ${open})`}\n`);
    await Promise.race([everythingWrittenOut(), pause(lastWordsMilliseconds)]);
    process.exit(this.#exit ?? failedRunExit);
  }
}

/** The addon at `path`, or undefined where there is none; one that is there but does not load throws with why. */
function addonAt(path: string): WireAddonModule | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    return loadWireAddon(path);
  } catch (error) {
    const [why] = messageOf(error).split(/\r?\n/);
    throw new Error(`${path} is there but does not load, so nothing is run: ${why}`, { cause: error });
  }
}

/** The addon's clock, or this thread's own, said once, where the addon is not there or does not run it. */
function startClock(milliseconds: number, addon: WireAddonModule | undefined, addonPath: string): EndClock {
  const clock = addon === undefined ? undefined : addonClock(addon, milliseconds);
  if (clock === undefined) {
    console.error(`weivel-host: the end is not bounded for a plugin that holds the program's thread, as no clock runs in ${addonPath}`);
  }
  return clock ?? new OwnThreadClock(milliseconds);
}

/**
 * The bounded end of the command line's process: once its run was asked to end or left its plan, the process ends
 * within `milliseconds`, whatever a plugin holds or left open, and at once when it is asked again after its run.
 *
 * @implNote Nothing here keeps the process: Node ends it before, as soon as nothing is open.
 */
export class BoundedEnd implements RunProgress {
  readonly #signals: readonly NodeJS.Signals[];
  readonly #onSignal: () => void;
  readonly #clock: EndClock;
  /** What is said while the run waits on nothing it named. */
  #stage = "the run is still at its plan";

  /**
   * Listens for `signals`, each telling `onAsked`, and starts the clock before a plugin can hold this thread.
   *
   * It throws, hearing nothing any more, where the addon does not load or the end of this process is bounded already.
   *
   * @implNote Node listens first, since on POSIX whoever hooks a signal later takes it.
   */
  constructor(milliseconds: number, signals: readonly NodeJS.Signals[], onAsked: () => void, addonPath: string = defaultWireAddonPath()) {
    this.#signals = signals;
    this.#onSignal = () => {
      this.#clock.asked();
      onAsked();
    };
    const addon = addonAt(addonPath);
    signals.forEach((signal) => process.on(signal, this.#onSignal));
    try {
      this.#clock = startClock(milliseconds, addon, addonPath);
    } catch (error) {
      this.#hearNoMore();
      throw error;
    }
    this.#clock.hold(this.#stage);
  }

  leaves(): void {
    this.#clock.begin();
    this.#stage = "the run left its plan, but did not end";
    this.#clock.hold(this.#stage);
  }

  waitsOn(holding: string | undefined): void {
    this.#clock.hold(holding ?? this.#stage);
  }

  stopped(exit: number): void {
    this.#clock.begin();
    this.#clock.hold("the run ended, but something a plugin or a library left holds the process");
    if (this.#clock.takesSignals) {
      this.#hearNoMore();
    }
    this.#clock.stopped(exit);
  }

  #hearNoMore(): void {
    this.#signals.forEach((signal) => process.off(signal, this.#onSignal));
  }
}
