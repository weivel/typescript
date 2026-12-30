import type { Waking } from "./stop-request.js";

/** What wakes a serving run: a flag whoever has something for it sets, and a promise settling when that happens. */
export class Wake implements Waking {
  #woken = false;
  #arrived: (() => void) | undefined;

  signal(): void {
    this.#woken = true;
    this.#arrived?.();
    this.#arrived = undefined;
  }

  take(): boolean {
    const woken = this.#woken;
    this.#woken = false;
    return woken;
  }

  arrived(): Promise<void> {
    if (this.#woken) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#arrived = resolve;
    });
  }
}
