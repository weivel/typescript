import { existsSync } from "node:fs";
import type { BlockingCalls } from "../../host/index.js";
import type { Standard } from "../../standard/index.js";
import { defaultWireAddonPath, loadWireAddon } from "./addon.js";

/**
 * The standard's pool for a host's `@blocking` C operations, reached through the addon, so none runs on libuv's
 * thread pool (records spec 10.7, B2); undefined when the addon is not there, the host then using koffi's worker.
 *
 * @implNote A description's prepared calls are kept for the life of the process: weivel_standard_calls_release may not
 * run while a call through them may still start, and a description lives as long as its library anyway.
 */
export function standardBlockingCalls(standard: Standard, addonPath: string = defaultWireAddonPath()): BlockingCalls | undefined {
  if (!existsSync(addonPath)) {
    return undefined;
  }
  const addon = loadWireAddon(addonPath);
  const tables = standard.wireTables(addon.engineVersion);
  if (tables === undefined) {
    return undefined;
  }
  let poolCall: ((calls: bigint, definition: bigint, operation: number, argumentsAddress: bigint) => Promise<number>) | undefined;
  return {
    prepare: (description) => standard.prepareCalls(description),
    call: (calls, definition, operation, argumentsAddress) => {
      poolCall ??= addon.blockingPool(tables.pool, standard.callsInvokeAddress());
      return poolCall(calls, definition, operation, argumentsAddress);
    },
  };
}
