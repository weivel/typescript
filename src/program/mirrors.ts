import type { Logger } from "../context/index.js";
import { messageOf } from "../host/activation-failure.js";
import type { Host, Plugin } from "../host/index.js";
import { alive } from "./alive.js";
import type { Wire, WireMirror } from "./wire/wire.js";

/** One mirror plugin. `settled` once its activation's outcome was heard, and `released` once its release is over. */
interface Mirror {
  readonly offered: WireMirror;
  plugin: bigint | undefined;
  active: boolean;
  settled: boolean;
  forgotten: boolean;
  release: Promise<void> | undefined;
  released: boolean;
}

/**
 * The mirror plugins of a run's imports: one registered for each provider another program lists, activated alone,
 * reported to the wire once its outcome is heard, and released when the wire says its provider was withdrawn, after
 * which the wire forgets it. One reported refused is forgotten by that report and released at once.
 */
export class Mirrors {
  readonly #host: Host;
  readonly #wire: Wire;
  readonly #log: Logger;
  readonly #changed: () => void;
  readonly #mirrors = new Map<number, Mirror>();

  constructor(host: Host, wire: Wire, log: Logger, changed: () => void) {
    this.#host = host;
    this.#wire = wire;
    this.#log = log;
    this.#changed = changed;
  }

  stand(offered: WireMirror): void {
    const mirror: Mirror = { offered, plugin: undefined, active: false, settled: false, forgotten: false, release: undefined, released: false };
    this.#mirrors.set(offered.id, mirror);
    const registered = alive(this.#host.register({ importName: offered.importName, identity: offered.identity, capabilities: { provides: offered.capabilities.map(({ capability }) => capability) } }, entryOf(offered)));
    if (registered.plugin === undefined) {
      this.#settle(mirror, false);
      this.#log.error(`The mirror of ${offered.importName} could not be registered: ${registered.refusal.detail ?? "the core refused it"}`);
      return;
    }
    mirror.plugin = registered.plugin;
    this.#activate(mirror, registered.plugin);
  }

  #activate(mirror: Mirror, plugin: bigint): void {
    const started = alive(this.#host.activate([plugin]));
    if (started.refusal !== undefined || started.plan.refusals.length > 0) {
      this.#settle(mirror, false);
      return;
    }
    void started.outcomes.then(
      ([outcome]) => this.#settle(mirror, outcome?.state === "active"),
      () => this.#settle(mirror, false),
    );
  }

  /** @implNote A mirror withdrawn meanwhile is reported no more, since the wire forgot it. */
  #settle(mirror: Mirror, active: boolean): void {
    if (!mirror.forgotten) {
      this.#wire.mirrored(mirror.offered.id, active);
      mirror.forgotten = !active;
      mirror.active = active && mirror.release === undefined;
    }
    mirror.settled = true;
    if (!active) {
      void this.#release(mirror);
    }
    this.#changed();
  }

  #release(mirror: Mirror): Promise<void> {
    mirror.active = false;
    mirror.release ??= this.#releaseOnce(mirror);
    return mirror.release;
  }

  async #releaseOnce(mirror: Mirror): Promise<void> {
    const failure = mirror.plugin === undefined ? undefined : await this.#failureOfReleasing(mirror.plugin);
    mirror.released = true;
    this.#changed();
    if (failure !== undefined) {
      this.#log.error(`Releasing the mirror of ${mirror.offered.importName} failed: ${messageOf(failure.error)}`, failure.error);
    }
  }

  async #failureOfReleasing(plugin: bigint): Promise<{ readonly error: unknown } | undefined> {
    try {
      await this.#host.release(plugin);
      return undefined;
    } catch (error) {
      return { error };
    }
  }

  withdraw(id: number): void {
    const mirror = this.#mirrors.get(id);
    const forget = (): void => {
      this.#wire.forget(id);
      if (mirror !== undefined) {
        mirror.forgotten = true;
      }
      this.#changed();
    };
    if (mirror === undefined) {
      forget();
      return;
    }
    void this.#release(mirror).then(forget, forget);
  }

  #of(connection: number): Mirror[] {
    return [...this.#mirrors.values()].filter((mirror) => mirror.offered.connection === connection);
  }

  /** Whether every mirror of the connection is active or refused. */
  haveSettled(connection: number): boolean {
    return this.#of(connection).every((mirror) => mirror.settled);
  }

  /** Whether nothing of the connection's mirrors is left, so plugins of their names may stand again. */
  areGone(connection: number): boolean {
    return this.#of(connection).every(isGone);
  }

  /** What the connection's active mirrors provide, each capability once. */
  capabilitiesOf(connection: number): string[] {
    return [...new Set(this.#of(connection).filter((mirror) => mirror.active).flatMap((mirror) => mirror.offered.capabilities.map(({ capability }) => capability)))];
  }

  /** Drops what is kept of a connection whose mirrors are gone. */
  drop(connection: number): void {
    this.#of(connection).forEach((mirror) => this.#mirrors.delete(mirror.offered.id));
  }

  get allAreGone(): boolean {
    return [...this.#mirrors.values()].every(isGone);
  }
}

function isGone(mirror: Mirror): boolean {
  return mirror.settled && mirror.forgotten && mirror.released;
}

function entryOf(offered: WireMirror): Plugin {
  return {
    activate: (context) => {
      for (const { capability, implementation } of offered.capabilities) {
        context.provide({ id: capability }, implementation);
      }
    },
  };
}
