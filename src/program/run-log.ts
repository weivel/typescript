import type { Logger } from "../context/index.js";
import { surface } from "./surface.js";

/**
 * The caller's log as a run writes to it: what it throws surfaces, and stops nothing the run was doing.
 *
 * @implNote An uncaught exception ends most processes, so while the run leaves its failures are held until it has left;
 * otherwise a full log would keep `stop` from being called.
 */
export class RunLog implements Logger {
  readonly #log: Logger;
  #held: unknown[] | undefined;

  constructor(log: Logger) {
    this.#log = log;
  }

  debug(message: string): void {
    this.#write(() => this.#log.debug(message));
  }

  info(message: string): void {
    this.#write(() => this.#log.info(message));
  }

  warn(message: string): void {
    this.#write(() => this.#log.warn(message));
  }

  error(message: string, cause?: unknown): void {
    this.#write(() => this.#log.error(message, cause));
  }

  /** Has what the log throws wait for `surfacesHeld`. */
  holdsFailures(): void {
    this.#held ??= [];
  }

  surfacesHeld(): void {
    this.#held?.forEach(surface);
    this.#held = undefined;
  }

  #write(write: () => void): void {
    try {
      write();
    } catch (error) {
      if (this.#held === undefined) {
        surface(error);
      } else {
        this.#held.push(error);
      }
    }
  }
}
