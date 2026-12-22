import { existsSync } from "node:fs";
import type { BlockingCalls } from "../../host/index.js";
import type { Standard } from "../../standard/index.js";
import { defaultWireAddonPath, loadWireAddon, type BlockingPool } from "./addon.js";

/** A host's blocking calls on the standard's pool, whose threads end with whoever made it. */
export interface PooledCalls extends BlockingCalls {
  /** Rejects every call from now on, and ends the pool's threads once each running one was answered. */
  close(): void;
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
    call: (calls, definition, operation, argumentsAddress) => {
      if (closed) {
        return Promise.reject(new Error("the pool of its host was closed"));
      }
      pool ??= addon.blockingPool(tables.pool, standard.callsInvokeAddress());
      return pool.call(calls, definition, operation, argumentsAddress);
    },
    close: () => {
      closed = true;
      pool?.close();
    },
  };
}
