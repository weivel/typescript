import { join } from "node:path";
import koffi from "koffi";
import { sharedLibraryFileName } from "../../src/core/library-file.ts";
import type { BlockingCalls, DescribedHandle } from "../../src/host/index.ts";
import { bindLibrary, type BoundLibrary } from "../../src/host/libraries.ts";
import type { LibraryDeclaration, Standard } from "../../src/standard/index.ts";

export const waitsLibraryPath = join(import.meta.dirname, "..", "..", "native", "test", sharedLibraryFileName("weivel_waits"));

const deskId = "waits-desk";

const waitsDeclaration = JSON.stringify({
  importName: "waits",
  version: "1.0.0",
  describedBy: "waits_contracts",
  services: [{ id: deskId, revision: 1, kind: "definition" }],
});

export interface Note {
  readonly name?: string;
  readonly bytes?: Uint8Array;
  readonly texts?: readonly string[];
  readonly next?: Note;
}

export interface Reading {
  readonly note: Note;
  readonly text: string;
  readonly numbers: readonly number[];
}

/** Whom the desk calls. */
export interface Ear {
  hear(heard: { value: number }): void;
}

/** What the desk offers, as its description binds it. */
export interface Desk {
  read(input: Reading): Promise<{ readonly before: number; readonly after: number }>;
  open(input: { note: Note }): Promise<DescribedHandle>;
  hear(input: { line: DescribedHandle }): Promise<number>;
  tell(input: { told: Ear; times: number }): Promise<void>;
  keep(input: { told: Ear }): Promise<DescribedHandle>;
  overhear(input: { told: Ear }): Promise<void>;
  ring(input: { times: number }): Promise<unknown>;
  ring_here(input: { times: number }): Promise<unknown>;
  ring_alone(input: { times: number }): Promise<void>;
}

/** What the library saw, as `waits_counts` in `addon/waits/waits.h` says. */
export interface WaitsCounts {
  readonly waiting: number;
  readonly returned: number;
  readonly changed: number;
  readonly linesReleased: number;
  readonly releasedUnderCall: number;
  readonly rungAlone: number;
  readonly refusedAlone: number;
}

/** A reading with something of every kind a call can point at, no two alike. */
export function readingOf(seed: number): Reading {
  return {
    note: {
      name: `note ${seed}`,
      bytes: Uint8Array.from({ length: 64 }, (_, index) => (index * 7 + seed) % 256),
      texts: Array.from({ length: 8 }, (_, index) => `text ${index} of ${seed}, long enough for a block of its own`),
      next: { name: `after note ${seed}`, texts: [`the last of ${seed}`] },
    },
    text: `reading ${seed} `.repeat(20),
    numbers: Array.from({ length: 16 }, (_, index) => index * seed),
  };
}

const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** The desk as the binding of `library` offers it, and each time its binary was unmapped. */
export interface BoundDesk {
  readonly library: BoundLibrary;
  readonly desk: Desk;
  readonly unmapped: string[];
}

export function deskOf(standard: Standard, blockingCalls: BlockingCalls | undefined): BoundDesk {
  const unmapped: string[] = [];
  const library = bindLibrary(waitsLibraryPath, declarationOf(standard), () => unmapped.push("unmapped"), standard, blockingCalls);
  return { library, desk: library.described.get(deskId) as unknown as Desk, unmapped };
}

export function declarationOf(standard: Standard): LibraryDeclaration {
  const read = standard.readLibrary(waitsDeclaration);
  if (read.value === undefined) {
    throw new Error(`the standard refused the waits library: ${read.refusal?.detail}`);
  }
  return read.value;
}

/** The desk and its description as the library's text holds it, for a test that binds it by hand; both live as long as the process. */
export function lentDeskOf(standard: Standard): { readonly definition: object; readonly description: object } {
  const binary = koffi.load(waitsLibraryPath);
  const text = (binary.func("const char *waits_contracts(void)") as () => string)();
  const contracts = standard.readContracts(new TextEncoder().encode(text)).value!;
  return { definition: (binary.func("void *waits_desk_definition(void)") as () => object)(), description: contracts.named(deskId)!.description };
}

/** The library's gate and counts, through a binary of the test's own, so both answer once the host closed its own. */
export class Waits {
  readonly #binary = koffi.load(waitsLibraryPath);
  readonly #begin = this.#binary.func("void waits_begin(int32_t shut)");
  readonly #openGate = this.#binary.func("void waits_open_gate(void)");
  readonly #count = this.#binary.func("void waits_count(_Out_ uint32_t *counts)");

  /** Forgets every count, its gate shut from now on. */
  constructor() {
    this.#begin(1);
  }

  openGate(): void {
    this.#openGate();
  }

  get counts(): WaitsCounts {
    const counted = new Uint32Array(7);
    this.#count(counted);
    const [waiting, returned, changed, linesReleased, releasedUnderCall, rungAlone, refusedAlone] = [...counted] as [number, number, number, number, number, number, number];
    return { waiting, returned, changed, linesReleased, releasedUnderCall, rungAlone, refusedAlone };
  }

  /** Waits until `calls` calls wait at the gate at once; throws when they do not within `milliseconds`. */
  async waiting(calls: number, milliseconds = 10_000): Promise<void> {
    await this.#until(() => this.counts.waiting === calls, () => `${this.counts.waiting} of ${calls} calls wait at once`, milliseconds);
  }

  /** Waits until `calls` calls have returned. */
  async returned(calls: number, milliseconds = 10_000): Promise<void> {
    await this.#until(() => this.counts.returned === calls, () => `${this.counts.returned} of ${calls} calls returned`, milliseconds);
  }

  /** Waits until threads of the library's own rang `times` times. */
  async rungAlone(times: number, milliseconds = 10_000): Promise<void> {
    await this.#until(() => this.counts.rungAlone === times, () => `the library rang ${this.counts.rungAlone} of ${times} times`, milliseconds);
  }

  async #until(isSo: () => boolean, said: () => string, milliseconds: number): Promise<void> {
    const since = Date.now();
    while (!isSo()) {
      if (Date.now() - since > milliseconds) {
        throw new Error(said());
      }
      await pause(2);
    }
  }
}
