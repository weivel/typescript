import { ReachKind, Status } from "../core/index.js";
import type { Capabilities, CapabilityType, ImplementationListener } from "./model.js";
import { ContractMismatchError, failureOf } from "./refusal.js";
import { startWatching } from "./services.js";
import { ensureAttached, type Attachment, type ContextState } from "./state.js";

/** The verified implementations of `id`; a refusal is thrown. */
function all(state: ContextState, plugin: bigint, id: string): unknown[] {
  const { listed, implementations } = state.call(() => {
    const listed = state.core.allCapabilities(plugin, id);
    const implementations: unknown[] = [];
    for (const { implementation } of listed.value ?? []) {
      const offered = state.implementations.lookup(implementation);
      if (offered !== undefined) {
        state.hold(plugin, implementation, ReachKind.Capability, offered);
        implementations.push(offered.object);
      }
    }
    return { listed, implementations };
  });
  if (listed.status !== Status.Ok) {
    throw failureOf("weivel_all_capabilities", listed);
  }
  return implementations;
}

function offers(object: unknown, operation: string): boolean {
  return typeof object === "object" && object !== null && typeof (object as Record<string, unknown>)[operation] === "function";
}

/** @throws ContractMismatchError naming the first operation of `id`'s contract that `object` does not offer. */
function refuseUnlikeItsContract(state: ContextState, id: string, object: unknown): void {
  const missing = state.contracts.get(id)?.operations.find((operation) => !offers(object, operation));
  if (missing !== undefined) {
    throw new ContractMismatchError(id, missing);
  }
}

/**
 * Provides `object` as the plugin's implementation of `id`, throwing the core's refusal, or a ContractMismatchError
 * before the core is asked when a loaded library publishes a contract for `id` that `object` does not fulfil.
 */
export function provideCapability(state: ContextState, plugin: bigint, id: string, object: unknown): void {
  refuseUnlikeItsContract(state, id, object);
  const result = state.call(() => {
    const provided = state.core.provideCapability(plugin, id);
    if (provided.status === Status.Ok && provided.value !== undefined) {
      state.implementations.add(provided.value, { id, object, owner: plugin });
      state.rememberHandle(plugin, provided.value);
    }
    return provided;
  });
  if (result.status !== Status.Ok) {
    throw failureOf("weivel_provide_capability", result);
  }
}

/**
 * @remarks A mirror is registered under the import name of the plugin it mirrors, so the ledger names that plugin for an
 * implementation another program serves too.
 */
function providerOf(state: ContextState, plugin: bigint, implementation: unknown): string | undefined {
  for (const [handle, offered] of state.implementations.entries()) {
    if (offered.object === implementation && state.holdings.lookup(plugin, handle) !== undefined) {
      return state.core.ledgerEntry(offered.owner).value?.importName ?? undefined;
    }
  }
  return undefined;
}

/** The capabilities of a context; a call through a detached one throws DetachedError and reaches nothing. */
export function createCapabilities(state: ContextState, attachment: Attachment): Capabilities {
  const plugin = attachment.plugin;
  return {
    all: <Implementation>(type: CapabilityType<Implementation>) => {
      ensureAttached(attachment);
      return all(state, plugin, type.id) as Implementation[];
    },
    watch: <Implementation>(type: CapabilityType<Implementation>, listener: ImplementationListener<Implementation>) => {
      ensureAttached(attachment);
      return startWatching(
        state,
        plugin,
        type.id,
        "weivel_watch_capability",
        () => state.core.watchCapability(plugin, type.id),
        listener as (implementation: unknown, change: string) => void,
      );
    },
    providerOf: (implementation) => {
      ensureAttached(attachment);
      return providerOf(state, plugin, implementation);
    },
    enumsOf: <Implementation>(type: CapabilityType<Implementation>) => state.contracts.get(type.id)?.enums,
  };
}
