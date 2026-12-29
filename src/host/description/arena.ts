import koffi from "koffi";
import { runEach } from "../../core/each.js";
import { EmbeddedNulError } from "../../core/text.js";

const encoder = new TextEncoder();

/** The native memory of one call, outside the garbage collector's reach: none of it moves or goes before `free`. */
export interface CallMemory {
  /** `byteSize` zeroed bytes, at least one. */
  allocate(byteSize: number): object;
  /** A copy of `bytes`, of which there is at least one. */
  bytes(bytes: Uint8Array): object;
  /** `text` as NUL-terminated UTF-8; it holds no NUL. */
  text(text: string): object;
  /** Frees every block. */
  free(): void;
}

/** Memory koffi allocates, for a call made through koffi. */
export class KoffiMemory implements CallMemory {
  readonly #blocks: object[] = [];

  allocate(byteSize: number): object {
    const block = koffi.alloc("uint8_t", byteSize) as object;
    this.#blocks.push(block);
    koffi.encode(block, 0, "uint8_t", new Uint8Array(byteSize), byteSize);
    return block;
  }

  bytes(bytes: Uint8Array): object {
    const block = koffi.alloc("uint8_t", bytes.length) as object;
    this.#blocks.push(block);
    koffi.encode(block, 0, "uint8_t", bytes, bytes.length);
    return block;
  }

  text(text: string): object {
    return this.bytes(encoder.encode(`${text}\u0000`));
  }

  free(): void {
    for (const block of this.#blocks.splice(0)) {
      koffi.free(block);
    }
  }
}

/**
 * What one call holds until it has returned: the native memory it writes its inputs and empty answers into, and the
 * handles it was handed.
 */
export class CallArena {
  readonly #memory: CallMemory;
  readonly #lettingGo: (() => void)[] = [];
  #memoryHolders = 1;

  constructor(memory: CallMemory = new KoffiMemory()) {
    this.#memory = memory;
  }

  /** `byteSize` zeroed bytes, never fewer than one so every block is a real address. */
  allocate(byteSize: number): object {
    return this.#memory.allocate(Math.max(byteSize, 1));
  }

  /** `text` as NUL-terminated UTF-8, or NULL for null. @throws EmbeddedNulError for a text holding a NUL. */
  text(text: string | null): object | null {
    if (text === null) {
      return null;
    }
    if (text.includes("\u0000")) {
      throw new EmbeddedNulError(text);
    }
    return this.#memory.text(text);
  }

  /** A copy of `bytes`, or NULL when there are none. */
  bytes(bytes: Uint8Array): object | null {
    return bytes.length === 0 ? null : this.#memory.bytes(bytes);
  }

  /** Has `letGo` run once the call is done. */
  onFree(letGo: () => void): void {
    this.#lettingGo.push(letGo);
  }

  /** Keeps the memory past the call, for an answer that lives in it, until what this answers is called. */
  holdMemory(): () => void {
    this.#memoryHolders += 1;
    return () => this.#dropMemory();
  }

  #dropMemory(): void {
    this.#memoryHolders -= 1;
    if (this.#memoryHolders === 0) {
      this.#memory.free();
    }
  }

  /**
   * Frees every block nothing holds past the call, then lets go of all the call was handed.
   *
   * @throws what letting go of any of it threw, once all of it is let go.
   */
  free(): void {
    this.#dropMemory();
    runEach(this.#lettingGo.splice(0), "What the call was handed could not be let go fully.");
  }
}
