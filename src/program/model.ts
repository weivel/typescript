import type { Logger } from "../context/index.js";
import type { NativeValue } from "../host/index.js";
import type { HostJoinState, HostJoinWhy, HostMode, HostPluginState } from "../standard/index.js";

export interface RunHostOptions {
  /** The binary of the library that serves `weivel.host`; its declaration is the `library.json` beside it. */
  readonly hostLibraryPath: string;
  /** Handed to the host library's `start`, in order. */
  readonly arguments?: readonly string[];
  /** The run's stop request, honoured from the moment `start` answered OK. */
  readonly signal?: AbortSignal;
  /** The core's shared library; `native/` beside the package by default. */
  readonly coreLibraryPath?: string;
  /** The standard's shared library; `native/` beside the package by default. */
  readonly standardLibraryPath?: string;
  /** The wire's Node-API addon, loaded for the blocking calls of a library and for calls between programs; `native/` beside the package by default. */
  readonly wireAddonPath?: string;
  /** Where the program writes what went wrong and the core's logs; the console by default. */
  readonly log?: Logger;
  /** The export of each plugin's entry module that is the plugin; `default` by default. */
  readonly entryExport?: string;
}

/** A host program `startHost` started in this process. */
export interface RunningHost {
  /** Settles with the code the run exits with once it has ended, by a stop request or by itself. */
  readonly ended: Promise<number>;
  /**
   * The object the plugin whose manifest's `importName` is `plugin` itself registered under the service id `id` and
   * still has registered, or undefined: a registration under the id by another plugin or the host is never answered.
   */
  service<Service>(plugin: string, id: string): Service | undefined;
  /** Requests the run's stop and answers `ended`; every call after the first answers the same. */
  stop(): Promise<number>;
}

/** Whether a text of the plan is set: neither NULL nor past the size the provider answered. */
export function isSet(text: string | null | undefined): text is string {
  return text !== undefined && text !== null;
}

/** The code the program exits with when `start` did not answer OK, or `stop` answered no code. */
export const failedRunExit = 1;

export interface PlannedLibrary {
  readonly binary: string;
  readonly declaration: string;
}

export interface PlannedPlugin {
  readonly directory: string;
  readonly manifest: string;
  readonly entry: string;
}

/** A weivel_standard_host_export: the capabilities the program serves at its endpoint to a peer proving the secret. */
export interface PlannedExport {
  readonly capabilities: readonly string[];
  readonly endpoint?: string | null;
  readonly secret: Uint8Array;
}

/** A weivel_standard_host_import: the endpoint the program imports from, proving the secret. */
export interface PlannedImport {
  readonly endpoint?: string | null;
  readonly secret?: Uint8Array;
}

/**
 * A weivel_standard_host_plan as the bound `start` answers it: a NULL text is null, a NONE value is undefined, and a
 * member past the size the provider answered is left out.
 */
export interface HostPlan {
  readonly mode: HostMode;
  readonly libraries: readonly PlannedLibrary[];
  readonly plugins: readonly PlannedPlugin[];
  readonly action_plugin?: string | null;
  readonly action_name?: string | null;
  readonly action_arguments?: NativeValue;
  readonly action_service?: string | null;
  readonly action_method?: string | null;
  /** How many events each subscription holds, 0 meaning the standard's default; absent from a provider compiled before it. */
  readonly event_queue_capacity?: number;
  /** What the program serves to and takes from other programs; absent from a provider compiled before them. */
  readonly exports?: readonly PlannedExport[];
  readonly imports?: readonly PlannedImport[];
}

/** A weivel_standard_host_join as the bound `tick` answers it: a NULL endpoint is null, and a NULL secret undefined. */
export interface HostJoin {
  readonly id: number | bigint;
  readonly endpoint?: string | null;
  readonly secret?: Uint8Array;
}

/** When to tick next, milliseconds since the Unix epoch or undefined for never, and what to connect to as well. */
export interface HostNext {
  readonly at: number | undefined;
  readonly joins: readonly HostJoin[];
}

/** A weivel_standard_host_joined as the bound `joined` takes it, what is left out being NULL or 0. */
export interface HostJoined {
  readonly id: number | bigint;
  readonly state: HostJoinState;
  readonly why?: HostJoinWhy | undefined;
  readonly was_listed?: 0 | 1;
  readonly detail?: string;
  readonly capabilities?: readonly string[];
}

/** A weivel_standard_host_outcome as the bound `started` takes it. */
export interface HostOutcome {
  readonly manifest: string;
  readonly state: HostPluginState;
  readonly detail: string | null;
}

/** How an ACTION run's action ended: the value it answered, `undefined` for nothing, or why it threw. */
export type ActionEnding = { readonly result: NativeValue | undefined } | { readonly failure: string };
