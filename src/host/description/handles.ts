import { runEach } from "../../core/each.js";
import type { CallArena } from "./arena.js";

/**
 * An opaque object a described operation answered, which lives until its `release()`, its library's unload, or, when
 * it was got through a definition an answer carried, the release of that answer.
 */
export interface DescribedHandle {
  /**
   * Frees the handle through the release its description names, once every call that was handed it has returned; a
   * later call, or one after the unload, does nothing.
   */
  release(): void;
}

interface HandleState {
  readonly pointer: object | null;
  /** The opaque type of a handle, or null for an answer kept alive, which no operation takes back. */
  readonly type: string | null;
  /** What holds it, whose library's definitions take the handle back. */
  readonly holder: HandleHoldings;
  /** Frees what is held and calls `freed` once it is, which may be later. */
  readonly free: (freed: () => void) => void;
  live: boolean;
  /** How many calls that were handed the handle run or wait for a worker. */
  calls: number;
}

const states = new WeakMap<DescribedHandle, HandleState>();

/**
 * Every handle one library's definitions answered, and every answer kept alive for a definition it carried, that
 * nobody has released yet, so its unload releases each of them while its binary is still open. What was got through a
 * definition an answer carried is held by a child, which the release of that answer releases; a handle any of them
 * holds is taken back by every definition of the same library.
 */
export class HandleHoldings {
  /** What is not freed yet, released or not. */
  readonly #unfreed = new Set<HandleState>();
  #whenAllFreed: (() => void) | undefined;

  /** @param library what every holdings of one library shares, so a handle any of them answered is taken by all. */
  constructor(readonly library: object = {}) {}

  /** Holdings of the same library whose release releases only what they hold. */
  child(): HandleHoldings {
    return new HandleHoldings(this.library);
  }

  /** Wraps `pointer`, of the opaque `type`, which `free` releases. */
  hold(pointer: object, type: string, free: (pointer: object) => void): DescribedHandle {
    return this.#held(pointer, type, (freed) => {
      try {
        free(pointer);
      } finally {
        freed();
      }
    });
  }

  /**
   * Keeps an answer alive until its release, which `free` performs, calling `freed` once it has; no operation takes the
   * answer back as a handle.
   */
  keep(free: (freed: () => void) => void): DescribedHandle {
    return this.#held(null, null, free);
  }

  #held(pointer: object | null, type: string | null, free: (freed: () => void) => void): DescribedHandle {
    const state: HandleState = { pointer, type, holder: this, free, live: true, calls: 0 };
    const handle: DescribedHandle = Object.freeze({ release: () => this.#release(state) });
    states.set(handle, state);
    this.#unfreed.add(state);
    return handle;
  }

  /**
   * The pointer `handle` stands for, to hand a definition of this library, whichever of its holdings holds it. It is
   * not freed before the call that writes into `arena` is done, though it be released before.
   *
   * @implNote A blocking call counts from here on, while it still waits for a worker, since nothing can take it back
   * from the queue it stands in.
   *
   * @throws TypeError for anything but a live handle of `type` that this library answered.
   */
  pointerOf(handle: unknown, type: string, where: string, arena: CallArena): object {
    const state = typeof handle === "object" && handle !== null ? states.get(handle as DescribedHandle) : undefined;
    if (state === undefined || state.holder.library !== this.library || state.type === null) {
      throw new TypeError(`${where} takes a handle this library answered.`);
    }
    if (state.type !== type) {
      throw new TypeError(`${where} takes a ${type}, and the handle it was handed is a ${state.type}.`);
    }
    if (!state.live) {
      throw new TypeError(`${where} was handed a handle that has been released.`);
    }
    state.calls += 1;
    arena.onFree(() => {
      state.calls -= 1;
      state.holder.#freeIfUnused(state);
    });
    return state.pointer!;
  }

  /**
   * Releases every handle still held, in the order they were answered, and calls `then` once all of them are freed: at
   * once, unless a call that was handed one has not returned.
   *
   * @throws what the release of any handle threw, once all of them were released.
   */
  releaseAll(then: () => void = () => {}): void {
    this.#whenAllFreed = then;
    const releases = [...this.#unfreed].map((state) => () => this.#release(state));
    runEach([...releases, () => this.#sayWhenAllFreed()], "The handles could not be released fully.");
  }

  #release(state: HandleState): void {
    if (!state.live) {
      return;
    }
    state.live = false;
    this.#freeIfUnused(state);
  }

  #freeIfUnused(state: HandleState): void {
    if (state.live || state.calls > 0) {
      return;
    }
    state.free(() => {
      this.#unfreed.delete(state);
      this.#sayWhenAllFreed();
    });
  }

  #sayWhenAllFreed(): void {
    if (this.#unfreed.size === 0) {
      const then = this.#whenAllFreed;
      this.#whenAllFreed = undefined;
      then?.();
    }
  }
}
