/** setTimeout's longest delay; a longer wait is made of several. */
const longestTimeout = 2 ** 31 - 1;

/** What ended a serving run's wait: its stop request, the time of its next tick, or something waking it. */
export type WaitEnd = "stopped" | "due" | "woken";

/** What may wake a serving run's wait besides its stop request and its time, as the event bus does. */
export interface Waking {
  /** Whether it woke the run since this was last asked, clearing it. */
  take(): boolean;
  /** Settles the next time it wakes the run, or at once when it has woken it already. */
  arrived(): Promise<void>;
}

const nothingWakes: Waking = { take: () => false, arrived: () => new Promise(() => {}) };

/** A run's stop request, read from an AbortSignal: once it aborts, it stays requested. */
export class StopRequest {
  readonly #signal: AbortSignal | undefined;
  /** Settles once the stop is requested; never, for a run given no signal. */
  readonly #arrived: Promise<void>;
  #stopListening: () => void = () => {};

  constructor(signal?: AbortSignal) {
    this.#signal = signal;
    this.#arrived = new Promise((resolve) => {
      if (signal === undefined) {
        return;
      }
      if (signal.aborted) {
        resolve();
        return;
      }
      const listener = (): void => resolve();
      signal.addEventListener("abort", listener, { once: true });
      this.#stopListening = () => signal.removeEventListener("abort", listener);
    });
  }

  get requested(): boolean {
    return this.#signal?.aborted === true;
  }

  /**
   * Waits until the stop is requested, `clock` reads `at` or later, reading it again after every wait, or `waking`
   * wakes the run, answering which in that order of precedence, so a run woken without end never holds back a time
   * that has come; a wake answered is cleared, and one passed over for the time stays for the next wait. With `at`
   * undefined, only the stop request or a wake ends it.
   */
  async until(at: number | undefined, waking: Waking = nothingWakes, clock: () => number = Date.now): Promise<WaitEnd> {
    for (;;) {
      if (this.requested) {
        return "stopped";
      }
      const now = clock();
      if (at !== undefined && now >= at) {
        return "due";
      }
      if (waking.take()) {
        return "woken";
      }
      await this.#sleep(at === undefined ? undefined : Math.min(at - now, longestTimeout), waking);
    }
  }

  #sleep(milliseconds: number | undefined, waking: Waking): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slept = new Promise<void>((resolve) => {
      if (milliseconds !== undefined) {
        timer = setTimeout(resolve, milliseconds);
      }
    });
    return Promise.race([slept, this.#arrived, waking.arrived()]).finally(() => clearTimeout(timer));
  }

  /** Stops listening to the signal. */
  dispose(): void {
    this.#stopListening();
  }
}
