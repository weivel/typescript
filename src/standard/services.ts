import type { NativeValue } from "../host/description/values.js";

/**
 * A setting's value, one of the kinds `services.h` publishes: text, a finite number, or a boolean.
 *
 * @implNote services.h's kind NONE is never a value to store; here it is `undefined`, which `get` answers for a key
 * neither stored nor defaulted and which `set` does not take.
 */
export type SettingValue = string | number | boolean;

/** Why a provider declined an operation, as services.h's `weivel_standard_service_refusal` carries it. */
export class ServiceRefusal extends Error {
  readonly detail: string;
  readonly fix: string;

  constructor(detail: string, fix: string) {
    super(detail);
    this.name = "ServiceRefusal";
    this.detail = detail;
    this.fix = fix;
  }
}

/**
 * The settings a host reads, served under the standard's config service id, as `weivel_standard_config` defines them.
 * An operation the provider declines rejects with a ServiceRefusal; one handed what is not a value, such as a number
 * that is not finite, rejects with a TypeError and changes nothing.
 *
 * @implNote Every operation answers a promise, as services.h asks of a language whose interface is asynchronous, so a
 * provider in another process answers once the write has reached it. Nothing is released: an answer is a value the
 * garbage collector frees, which is all services.h's per-kind releases do.
 */
export interface Config {
  /** Every setting, the provider's defaults merged with what the host stores, each key once. */
  all(): Promise<Readonly<Record<string, SettingValue>>>;
  /** One setting, undefined when the key is neither stored nor defaulted. */
  get(key: string): Promise<SettingValue | undefined>;
  /** Stores one setting, replacing any value it had, so `get` and `all` answer it from then on. */
  set(key: string, value: SettingValue): Promise<void>;
  /** One setting whole, a list or record included; undefined when neither stored nor defaulted. */
  get_tree(key: string): Promise<NativeValue | undefined>;
  /** The file `set` writes when given no other place, as an absolute path; undefined when the provider keeps the settings in no file. */
  settings_file(): Promise<string | undefined>;
}

/**
 * The secrets a host keeps, served under the standard's secrets service id, as `weivel_standard_secrets` defines
 * them: any bytes, so a secret that is text is stored as its UTF-8.
 *
 * @implNote Promises and no releases, as for Config.
 */
export interface Secrets {
  /** Removes one secret; removing one that is not there succeeds. */
  remove(name: string): Promise<void>;
  /** One secret, undefined when the name holds none. */
  get(name: string): Promise<Uint8Array | undefined>;
  /** Stores one secret, replacing any value it had. */
  set(name: string, bytes: Uint8Array): Promise<void>;
}

/**
 * The absolute directories a host stores files in, served under the standard's paths service id, as
 * `weivel_standard_paths` defines them. Each answers the same path on every call; whether it exists yet is not
 * promised.
 *
 * @implNote Promises, as for Config; there is nothing to release.
 */
export interface Paths {
  /** Where files that can be rebuilt are kept. */
  cache(): Promise<string>;
  /** Where settings files are kept. */
  config(): Promise<string>;
  /** The directory the host offers as the plugin's own. */
  plugin(): Promise<string>;
}

type EveryOperationOf<Definition> = readonly (keyof Definition)[];

/** Each definition's operations, by the names services.h gives them, its releases left out. */
export const serviceOperations = {
  config: ["all", "get", "set", "get_tree", "settings_file"],
  secrets: ["remove", "get", "set"],
  paths: ["cache", "config", "plugin"],
} as const satisfies {
  readonly config: EveryOperationOf<Config>;
  readonly secrets: EveryOperationOf<Secrets>;
  readonly paths: EveryOperationOf<Paths>;
};

/** One event as a listener hears it, as `weivel_standard_event` carries it, read during the call that hears it. */
export interface HeardEvent {
  readonly topic: string;
  /** The identity of the plugin that published it, which the host fills and no publisher can. */
  readonly publisher: string;
  /** What was published; undefined when nothing was. */
  readonly payload: NativeValue | undefined;
  /** How many events of this subscription its full queue dropped since the one heard before this one. */
  readonly dropped: number | bigint;
}

/** Hears one event, on the host program's thread, never the publisher's; what it throws is logged and goes no further. */
export type EventListener = (event: HeardEvent) => void;

/** One subscription, heard until its release. */
export interface EventSubscription {
  /**
   * Ends the subscription: once it returns, its listener is never heard again, and a release from inside that
   * listener takes effect when the listener returns. A second call does nothing.
   */
  release(): void;
}

/**
 * One plugin's events, served under the standard's events service id, as `weivel_standard_events` defines them: a
 * plugin publishes only on the topics its manifest lists in `events.publishes`, and subscribes only to those it lists
 * in `events.subscribes`. A topic it did not declare, or any call once its events are closed, throws a ServiceRefusal
 * naming the topic; a payload no value tree holds throws a TypeError.
 *
 * @implNote Synchronous, unlike Config: no operation waits for anything, a publisher never waits for a listener, and
 * a listener's own publishes, subscribes and releases take effect inside it, as `events.h` says they do.
 */
export interface Events {
  /** Publishes one event to every subscription to `topic` open now; `payload` undefined publishes none. */
  publish(topic: string, payload?: NativeValue): void;
  /** Subscribes `listener` to every event published on `topic` from now on, none from before. */
  subscribe(topic: string, listener: EventListener): EventSubscription;
}
