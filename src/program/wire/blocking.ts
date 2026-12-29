import { existsSync } from "node:fs";
import type { BlockingCall, BlockingCalls, PoolArguments } from "../../host/index.js";
import type { Standard } from "../../standard/index.js";
import { makeHeardDefinition } from "./definitions.js";
import { defaultWireAddonPath, loadWireAddon, type BlockingPool, type PoolMemory } from "./addon.js";

/** A host's blocking calls on the standard's pool, whose threads end with whoever made it. */
export interface PooledCalls extends BlockingCalls {
  /** Rejects every call from now on, and ends the pool's threads once each running one was answered. */
  close(): void;
}

class PooledCall implements BlockingCall {
  readonly #pool: BlockingPool;
  readonly #memory: PoolMemory;

  constructor(pool: BlockingPool) {
    this.#pool = pool;
    this.#memory = pool.openMemory();
  }

  allocate(byteSize: number): object {
    return this.#pool.takeMemory(this.#memory, byteSize);
  }

  bytes(bytes: Uint8Array): object {
    return this.#pool.copyBytes(this.#memory, bytes);
  }

  text(text: string): object {
    return this.#pool.copyText(this.#memory, text);
  }

  invoke(calls: bigint, definition: bigint, operation: number, { scalars, pointers }: PoolArguments): Promise<number> {
    return this.#pool.call(calls, definition, operation, scalars, pointers, this.#memory);
  }

  free(): void {
    this.#pool.freeMemory(this.#memory);
  }
}

/**
 * The standard's pool for a host's `@blocking` C operations, reached through the addon, so none runs on libuv's
 * thread pool (records spec 10.7, B2); undefined when the addon is not there, the host then using koffi's worker.
 */
export function standardBlockingCalls(standard: Standard, addonPath: string = defaultWireAddonPath()): PooledCalls | undefined {
  if (!existsSync(addonPath)) {
    return undefined;
  }
  const addon = loadWireAddon(addonPath);
  const tables = standard.wireTables(addon.engineVersion);
  if (tables === undefined) {
    return undefined;
  }
  let pool: BlockingPool | undefined;
  let closed = false;
  return {
    prepare: (description) => standard.prepareCalls(description),
    release: (calls) => standard.releaseCalls(calls),
    makeDefinition: (description) => makeHeardDefinition(addon, standard.closuresMakeAddress(), description),
    begin: () => {
      if (closed) {
        throw new Error("the pool of its host was closed");
      }
      pool ??= addon.blockingPool(tables.pool, standard.callsInvokeAddress());
      return new PooledCall(pool);
    },
    close: () => {
      closed = true;
      pool?.close();
    },
  };
}
