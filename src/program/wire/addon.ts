import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/** The Node-API addon (`addon/weivel_addon.c`): the engine version it was built against, the wires it opens, and what ends the process. */
export interface WireAddonModule {
  readonly engineVersion: number;
  /** A wire over the standard's tables, this thread its event loop; `onRecords` hears each drained batch's length. */
  open(
    engine: bigint,
    pump: bigint,
    pool: bigint,
    refusalRelease: bigint,
    staging: ArrayBuffer,
    records: ArrayBuffer,
    onRecords: (length: number) => void,
    withdrawalMilliseconds?: number,
  ): WireAddon;
  /** The pump's clock, in milliseconds. */
  now(): number;
  /** A crossing that does nothing, which the benchmarks measure. */
  nothing(): void;
  /** The pool for `@blocking` C operations, one per call of this, made from the standard's pool table. */
  blockingPool(pool: bigint, callsInvoke: bigint): BlockingPool;
  /**
   * The definitions JavaScript hands to C in this environment. `relay` is a C function of koffi's taking nothing, by
   * which a call on this thread reaches `answer`; `hear` answers every call with a status.
   */
  hearDefinitions(relay: bigint, hear: (holder: number, operation: number, parameters: readonly unknown[]) => number): HeardDefinitions;
  /**
   * Counts the process's terminate signals from now on, beside Node, which has to listen for them before; false when it
   * cannot. In a runtime that `standsOnLibuv` it also keeps libuv from ever giving them back to the platform.
   */
  hearTerminateSignals(standsOnLibuv: boolean): boolean;
  /**
   * Has a thread of the addon's end the process once `milliseconds` passed since the end began, or a terminate signal
   * came after the run, with the run's code or `failedExit` while there is none; false when no thread starts. It
   * throws for whoever asks again in this process. `onDue` is called when the time is over and this thread is free, to
   * answer with sayStillOpen and writtenOut.
   */
  boundTheEnd(milliseconds: number, failedExit: number, onDue: () => void): boolean;
  /** The run was asked to end or left its plan, so the time counts. */
  beginTheEnd(): void;
  /** What the process is said to be held by from now on. */
  holdTheEnd(held: string): void;
  /** The run ended with `exit`: from now on a terminate signal reaches the addon alone, and ends the process. */
  stopTheRun(exit: number): void;
  /** What still keeps the event loop going, empty for nothing. */
  sayStillOpen(open: string): void;
  /** All this thread wrote has left the process. */
  writtenOut(): void;
}

/** The definitions of one environment, whose calls all answer REFUSED from its end on. */
export interface HeardDefinitions {
  /** A definition of the checked `description`, made by the standard's closures, and its struct, for as long as the process. */
  make(closuresMake: bigint, description: object): { readonly definition: object; readonly struct: object };
  /** Has every call made from now on heard as `holder`'s, or refused for 0, and refuses at once those that wait. */
  hold(definition: object, holder: number): void;
  /** Answers the call that went through the relay last. */
  answer(): void;
}

/** The memory of one call, which the addon keeps while that call runs, whatever became of who made it. */
declare const poolMemory: unique symbol;
export type PoolMemory = object & { readonly [poolMemory]: true };

export interface BlockingPool {
  /** Memory for one call, until freeMemory. */
  openMemory(): PoolMemory;
  /** `byteSize` zeroed bytes of `memory`, which never move. */
  takeMemory(memory: PoolMemory, byteSize: number): object;
  /** `bytes`, or `text` as NUL-terminated UTF-8, copied into `memory`. */
  copyBytes(memory: PoolMemory, bytes: Uint8Array): object;
  copyText(memory: PoolMemory, text: string): object;
  /** Frees `memory` and all taken from it, its call having returned or never been made. */
  freeMemory(memory: PoolMemory): void;
  /**
   * Runs weivel_standard_calls_invoke, as `callsInvoke` names it, on a pool thread; a promise of the operation's status.
   * Each argument after the context lies in eight bytes of `scalars`, or is the pointer standing for it in `pointers`,
   * undefined for none. What lies in `memory` stays there until the operation returned, though this environment ends before.
   */
  call(calls: bigint, definition: bigint, operation: number, scalars: DataView, pointers: readonly (object | null | undefined)[], memory: PoolMemory): Promise<number>;
  /** Rejects every call from now on, and ends the pool's threads once each running call was answered. */
  close(): void;
}

/** What came of a connect: its `connection` when `outcome` is DONE, else the refusal's `detail`, empty for none. */
export interface ConnectAnswer {
  readonly outcome: number;
  readonly connection: number;
  readonly detail: string;
}

/**
 * One wire's calls, each one engine call. Ids are numbers: the engine counts them from 1 and never reaches 2^53. A
 * call answering a number below 0 answers the engine's outcome negated.
 */
export interface WireAddon {
  setStaging(staging: ArrayBuffer): void;
  setRecords(records: ArrayBuffer): void;
  drain(): void;
  contract(capability: string, description: bigint): number;
  exportCapabilities(capabilities: readonly string[], endpoint: string, secret: Uint8Array): number;
  provide(exportId: number, importName: string, identity: string, capabilities: readonly string[], token: number): number;
  withdraw(provider: number): number;
  listen(exportId: number, endpoint: string, secret: Uint8Array): string | undefined;
  /** Connects on the wire's pool, both copied first; undefined when there was no memory or no thread for it. */
  connect(endpoint: string, secret: Uint8Array): Promise<ConnectAnswer> | undefined;
  /** Has every connect that waits, or is made later, answer ENDED. */
  stopConnecting(): void;
  connected(connection: number): number;
  ended(connection: number): void;
  end(connection: number): number;
  accepted(exportId: number): number[];
  /** `within` is the SERVE whose handler makes the call, 0 for none, so the call carries its cause (spec 10.7). */
  call(target: number, operation: number, stagedLength: number, within: number): number;
  invoke(definition: bigint, description: bigint, operation: number, stagedLength: number): number;
  answer(call: number, status: number, stagedLength: number): number;
  release(reference: number): number;
  adoptHandle(token: number, type: string): [number, number];
  mirrored(mirror: number, outcome: number): number;
  forget(mirror: number): number;
  advance(): void;
  standIn(reference: number): bigint | null;
  /** The loop's synchronous C calls carry the cause of the SERVE `call` names until `leaveServe`; the cause before. */
  enterServe(call: number): bigint;
  leaveServe(previous: bigint): void;
  close(): void;
}

/** The addon the package's own build leaves in `native/`, beside the core and the standard. */
export function defaultWireAddonPath(): string {
  return join(import.meta.dirname, "..", "..", "..", "native", "weivel_addon.node");
}

const require = createRequire(import.meta.url);

/** Loads the addon at `path`; Node-API keeps one instance per path and environment. */
export function loadWireAddon(path: string = defaultWireAddonPath()): WireAddonModule {
  if (!existsSync(path)) {
    throw new Error(`The weivel wire addon is not at ${path}. Build it with \`node scripts/native.ts\`, or pass the path of a built one.`);
  }
  return require(path) as WireAddonModule;
}
