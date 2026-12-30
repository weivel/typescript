import type { Logger } from "../context/index.js";
import type { Wake } from "./wake.js";

/** How long a run's end waits for a cancel or an idle provider before it says so. */
const waitWarningMilliseconds = 5000;

/** What changed in a run's calls between programs: whoever waits for it looks again, and the serving run wakes. */
export class Changes {
  readonly #wake: Wake;
  readonly #log: Logger;
  #waiters: (() => void)[] = [];

  constructor(wake: Wake, log: Logger) {
    this.#wake = wake;
    this.#log = log;
  }

  tell(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    waiters.forEach((wake) => wake());
    this.#wake.signal();
  }

  /** Waits, on the loop, until `holds` holds, warning once it has waited long and every minute after. */
  async until(holds: () => boolean, stopped: () => boolean = () => false, warning?: string): Promise<void> {
    let warnAt = Date.now() + waitWarningMilliseconds;
    while (!holds() && !stopped()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 50);
        this.#waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (warning !== undefined && Date.now() >= warnAt) {
        this.#log.warn(warning);
        warnAt = Date.now() + 60_000;
      }
    }
  }
}
