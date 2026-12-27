import koffi from "koffi";
import type { Logger } from "../context/index.js";
import type { Host, LoadedLibrary, Plugin } from "../host/index.js";
import type { Standard } from "../standard/index.js";
import { loadWireAddon } from "./wire/addon.js";
import { EndedWhy } from "./wire/records.js";
import { Wire, type WireMirror } from "./wire/wire.js";
import { alive } from "./alive.js";
import type { HostPlan, PlannedExport, PlannedImport } from "./model.js";

/** How long a run's end waits for a cancel or an idle provider before it says so. */
const waitWarningMilliseconds = 5000;

interface CrossingImport {
  readonly planned: PlannedImport;
  readonly connection: number | undefined;
  listed: boolean;
  ended: boolean;
}

interface CrossingMirror {
  readonly mirror: WireMirror;
  plugin: bigint | undefined;
  settled: boolean;
  forgotten: boolean;
  released: boolean;
}

interface ServedPlugin {
  readonly handle: bigint;
  readonly importName: string;
  readonly identity: string;
}

function endpointOf(planned: { readonly endpoint?: string | null }): string {
  return planned.endpoint ?? "(no endpoint)";
}

function crosses(plan: HostPlan): boolean {
  return (plan.exports?.length ?? 0) > 0 || (plan.imports?.length ?? 0) > 0;
}

/**
 * The run's calls between programs from its opening to its end, as the C host program carries them: the engine made
 * once the libraries are loaded, the exports listened at and the imports connected before the plan's plugins are
 * activated, each import's list awaited, a provider served for each activated plugin implementing an exported
 * capability, and the run's end in rev 48's and rev 59's order: providers withdrawn, the exports' connections ended and
 * their drops' cancels run before the plugins are deactivated, the providers idle after, the imports ended once the
 * plan's plugins were released, every mirror forgotten, and the engine destroyed while the libraries are loaded.
 */
export class Crossing {
  readonly #wire: Wire;
  readonly #host: Host;
  readonly #plan: HostPlan;
  readonly #log: Logger;
  readonly #exportIds: (number | undefined)[] = [];
  readonly #imports: CrossingImport[] = [];
  readonly #mirrors = new Map<number, CrossingMirror>();
  readonly #idle: Promise<void>[] = [];
  readonly #providers: number[] = [];
  readonly #awaitingCancels = new Set<number>();
  readonly #cancelsReported = new Set<number>();
  #waiters: (() => void)[] = [];

  private constructor(host: Host, standard: Standard, plan: HostPlan, log: Logger, addonPath: string | undefined) {
    this.#host = host;
    this.#plan = plan;
    this.#log = log;
    this.#wire = new Wire(loadWireAddon(addonPath), standard, {
      mirror: (mirror) => this.#mirror(mirror),
      withdrawn: (mirror) => this.#withdrawn(mirror),
      listed: (connection) => this.#listed(connection),
      ended: (connection, why, detail) => this.#ended(connection, why, detail),
      cancelsRan: (connection) => this.#cancelsRan(connection),
      log: (level, text) => (level === "info" ? log.info(text) : log.warn(text)),
    });
  }

  /** The run's crossing when its plan exports or imports, its contracts handed in and its exports listened at. */
  static open(host: Host, standard: Standard, plan: HostPlan, libraries: readonly LoadedLibrary[], log: Logger, addonPath?: string): Crossing | undefined {
    if (!crosses(plan)) {
      return undefined;
    }
    const crossing = new Crossing(host, standard, plan, log, addonPath);
    crossing.#handInContracts(libraries);
    crossing.#openExports();
    return crossing;
  }

  #handInContracts(libraries: readonly LoadedLibrary[]): void {
    for (const library of libraries) {
      for (const [capability, contract] of library.contracts) {
        if (this.#wire.hasContract(capability) || contract.description === undefined || contract.pointer === undefined) {
          continue;
        }
        if (!this.#wire.contract(capability, contract.description, koffi.address(contract.pointer))) {
          this.#log.warn(`${capability} cannot cross: the wire refuses its contract`);
        }
      }
    }
  }

  #openExports(): void {
    for (const planned of this.#plan.exports ?? []) {
      this.#exportIds.push(this.#listen(planned));
    }
  }

  #listen(planned: PlannedExport): number | undefined {
    if (planned.endpoint === null || planned.endpoint === undefined) {
      this.#log.error(`The export at ${endpointOf(planned)} could not be registered`);
      return undefined;
    }
    const listened = this.#wire.listen(planned.capabilities, planned.endpoint, planned.secret);
    if (typeof listened === "string") {
      this.#log.error(`The export at ${planned.endpoint} could not listen: ${listened}`);
      return undefined;
    }
    for (const capability of planned.capabilities) {
      if (!this.#wire.hasContract(capability)) {
        this.#log.error(`The export at ${planned.endpoint} cannot serve ${capability}: no contract of it crosses`);
      }
    }
    return listened;
  }

  /** Connects to each import of the plan, once and before the plan's plugins are activated. What fails is logged and left out. */
  connectImports(): void {
    for (const planned of this.#plan.imports ?? []) {
      const connected = planned.endpoint === null || planned.endpoint === undefined ? "no endpoint was given" : this.#wire.connect(planned.endpoint, planned.secret);
      if (typeof connected === "string") {
        this.#log.error(`The import from ${endpointOf(planned)} could not connect: ${connected}`);
      }
      this.#imports.push({ planned, connection: typeof connected === "number" ? connected : undefined, listed: false, ended: false });
    }
  }

  #changed(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    waiters.forEach((wake) => wake());
  }

  /** Waits, on the loop, until `holds` holds, warning once it has waited `warning` long and every minute after. */
  async #until(holds: () => boolean, stopped: () => boolean = () => false, warning?: string): Promise<void> {
    let warnAt = Date.now() + waitWarningMilliseconds;
    while (!holds() && !stopped()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 50);
        this.#waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (warning !== undefined && Date.now() >= warnAt) {
        this.#log.warn(warning);
        warnAt = Date.now() + 60_000;
      }
    }
  }

  /** Waits until every import listed and settled its mirrors, or ended, or a stop is requested. */
  awaitImports(stopped: () => boolean): Promise<void> {
    return this.#until(() => this.#imports.every((crossing) => crossing.connection === undefined || crossing.ended || (crossing.listed && this.#mirrorsSettled(crossing.connection))), stopped);
  }

  #mirrorsSettled(connection: number): boolean {
    return [...this.#mirrors.values()].every((mirror) => mirror.mirror.connection !== connection || mirror.settled);
  }

  /** Serves every activated plugin's implementation of each exported capability whose contract crosses. */
  provideExports(plugins: readonly ServedPlugin[]): void {
    (this.#plan.exports ?? []).forEach((planned, at) => {
      const exportId = this.#exportIds[at];
      if (exportId === undefined) {
        return;
      }
      for (const plugin of plugins) {
        const implementations = new Map<string, object>();
        for (const capability of planned.capabilities) {
          const implementation = this.#host.capabilityProvidedBy(plugin.handle, capability);
          if (implementation !== undefined && this.#wire.hasContract(capability)) {
            implementations.set(capability, implementation);
          }
        }
        if (implementations.size === 0) {
          continue;
        }
        const provider = this.#wire.provide(exportId, plugin.importName, plugin.identity, implementations);
        if (provider === undefined) {
          this.#log.error(`${plugin.importName} cannot be served: the engine refused it`);
        } else {
          this.#providers.push(provider);
        }
      }
    });
  }

  /** Withdraws every provider, ends the exports' connections and waits until each one's drop ran its cancels. */
  async endExports(): Promise<void> {
    for (const provider of this.#providers.splice(0)) {
      this.#idle.push(this.#wire.withdraw(provider));
    }
    for (const exportId of this.#exportIds) {
      if (exportId === undefined) {
        continue;
      }
      for (const connection of this.#wire.accepted(exportId)) {
        if (!this.#cancelsReported.delete(connection)) {
          this.#awaitingCancels.add(connection);
        }
        this.#wire.end(connection);
      }
    }
    await this.#until(() => this.#awaitingCancels.size === 0, undefined, "The run waits for a provider's cancel of a call a dropped connection was serving");
  }

  /** Waits until every withdrawn provider is idle: every call into it returned, everything it answered released. */
  async awaitIdle(): Promise<void> {
    let idle = false;
    void Promise.all(this.#idle).then(() => {
      idle = true;
      this.#changed();
    });
    await this.#until(() => idle, undefined, "The run waits for a withdrawn provider to be idle");
  }

  /** Ends every import, waits for each to end and every mirror to be forgotten, then closes the engine. */
  async close(): Promise<void> {
    for (const crossing of this.#imports) {
      if (crossing.connection !== undefined && !crossing.ended) {
        this.#wire.end(crossing.connection);
      }
    }
    await this.#until(() => this.#imports.every((crossing) => crossing.connection === undefined || crossing.ended) && [...this.#mirrors.values()].every((mirror) => mirror.forgotten));
    for (const mirror of this.#mirrors.values()) {
      await this.#releaseMirror(mirror);
    }
    this.#wire.close();
  }

  #mirror(mirror: WireMirror): void {
    const kept: CrossingMirror = { mirror, plugin: undefined, settled: false, forgotten: false, released: false };
    this.#mirrors.set(mirror.id, kept);
    const entry: Plugin = {
      activate: (context) => {
        for (const { capability, implementation } of mirror.capabilities) {
          context.provide({ id: capability }, implementation);
        }
      },
    };
    const registered = alive(
      this.#host.register({ importName: mirror.importName, identity: mirror.identity, capabilities: { provides: mirror.capabilities.map((offered) => offered.capability) } }, entry),
    );
    if (registered.plugin === undefined) {
      this.#log.error(`The mirror of ${mirror.importName} could not be registered: ${registered.refusal.detail ?? "the core refused it"}`);
      this.#settle(kept, false);
      return;
    }
    kept.plugin = registered.plugin;
    const started = alive(this.#host.activate([registered.plugin]));
    if (started.refusal !== undefined || started.plan.refusals.length > 0) {
      this.#settle(kept, false);
      return;
    }
    void started.outcomes.then(
      ([outcome]) => this.#settle(kept, outcome?.state === "active"),
      () => this.#settle(kept, false),
    );
  }

  #settle(mirror: CrossingMirror, active: boolean): void {
    if (!mirror.forgotten && !mirror.settled) {
      this.#wire.mirrored(mirror.mirror.id, active);
      mirror.forgotten = !active;
    }
    mirror.settled = true;
    if (!active) {
      void this.#releaseMirror(mirror);
    }
    this.#changed();
  }

  async #releaseMirror(mirror: CrossingMirror): Promise<void> {
    if (mirror.plugin === undefined || mirror.released) {
      return;
    }
    mirror.released = true;
    await this.#host.release(mirror.plugin);
  }

  #withdrawn(id: number): void {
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
    void this.#releaseMirror(mirror).then(forget, forget);
  }

  #listed(connection: number): void {
    const crossing = this.#imports.find((candidate) => candidate.connection === connection);
    if (crossing !== undefined) {
      crossing.listed = true;
    }
    this.#changed();
  }

  #ended(connection: number, why: number, detail: string): void {
    const crossing = this.#imports.find((candidate) => candidate.connection === connection);
    this.#awaitingCancels.delete(connection);
    this.#cancelsReported.delete(connection);
    const said = detail === "" ? "no detail" : detail;
    if (crossing !== undefined) {
      crossing.ended = true;
      if (why === EndedWhy.Handshake) {
        this.#log.error(`The import from ${endpointOf(crossing.planned)} was refused: ${said}`);
      } else if (why !== EndedWhy.Host) {
        this.#log.warn(`The import from ${endpointOf(crossing.planned)} ended: ${said}`);
      }
    } else if (why !== EndedWhy.Host) {
      this.#log.warn(`A connection to an export ended: ${said}`);
    }
    this.#changed();
  }

  #cancelsRan(connection: number): void {
    if (!this.#awaitingCancels.delete(connection)) {
      this.#cancelsReported.add(connection);
    }
    this.#changed();
  }
}
