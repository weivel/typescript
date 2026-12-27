import { availableParallelism } from "node:os";
import { join } from "node:path";
import koffi from "koffi";
import { sharedLibraryFileName } from "../../src/core/library-file.ts";
import type { DescribedHandle } from "../../src/host/index.ts";

export const reelsLibraryPath = join(import.meta.dirname, "..", "..", "native", "test", sharedLibraryFileName("weivel_standard_reels"));

export const playerId = "reel-player";

export const reelsDeclaration = JSON.stringify({
  importName: "reels",
  version: "1.0.0",
  describedBy: "reels_contracts",
  services: [{ id: playerId, revision: 1, kind: "definition" }],
});

/** What the player offers, as its description binds it. */
export interface Player {
  load(input: { start: number }): Promise<DescribedHandle>;
  next(input: { playing: DescribedHandle }): Promise<number>;
  splice(input: { clip: { reel: DescribedHandle; skip: number } }): Promise<number>;
  lend(): Promise<{ readonly booth: Pick<Player, "load">; release(): void }>;
}

/** What the library saw, as `reel_counts` in the standard's `test/reels/reels.h` says. */
export interface ReelCounts {
  readonly entered: number;
  readonly released: number;
  readonly releasedUnderCall: number;
  readonly metReleased: number;
  readonly loansReleased: number;
  readonly releasedAfterLoan: number;
}

/** More calls than any runtime has workers for: Node four unless told otherwise, Bun as many as the machine runs at once. */
export const moreCallsThanWorkers = Math.max(Number(process.env.UV_THREADPOOL_SIZE ?? 4), availableParallelism()) * 2 + 1;

const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** The library's gate and what it counted, through a binary of the test's own, so both answer once the host closed its own. */
export class Reels {
  readonly #binary = koffi.load(reelsLibraryPath);
  readonly #begin = this.#binary.func("void reels_begin(int32_t shut)");
  readonly #openGate = this.#binary.func("void reels_open_gate(void)");
  readonly #count = this.#binary.func("void reels_count(_Out_ uint32_t *counts)");
  readonly #frames: Promise<number>[] = [];

  /** Forgets every count, its gate shut from now on. */
  constructor() {
    this.#begin(1);
  }

  openGate(): void {
    this.#openGate();
  }

  get counts(): ReelCounts {
    const counted = new Uint32Array(6);
    this.#count(counted);
    const [entered, released, releasedUnderCall, metReleased, loansReleased, releasedAfterLoan] = counted as unknown as [number, number, number, number, number, number];
    return { entered, released, releasedUnderCall, metReleased, loansReleased, releasedAfterLoan };
  }

  /** Waits until `calls` blocking calls are in the library. */
  async entered(calls: number): Promise<void> {
    while (this.counts.entered < calls) {
      await pause(2);
    }
  }

  /** Answers `frame`, and has `end` wait for its call. */
  playing(frame: Promise<number>): Promise<number> {
    this.#frames.push(frame);
    return frame;
  }

  /** Opens the gate and lets go of the binary once every call that was made has returned. */
  async end(): Promise<void> {
    this.openGate();
    await Promise.allSettled(this.#frames);
    this.#binary.unload();
  }
}
