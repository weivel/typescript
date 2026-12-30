import type { Logger } from "../context/index.js";
import type { Host, LoadedLibrary } from "../host/index.js";
import type { Standard } from "../standard/index.js";
import { Changes } from "./changes.js";
import { Contracts } from "./contracts.js";
import { endsInSilence, Imports, saidDetail } from "./imports.js";
import { Mirrors } from "./mirrors.js";
import type { HostPlan, PlannedExport, PlannedImport } from "./model.js";
import type { Wake } from "./wake.js";
import { loadWireAddon } from "./wire/addon.js";
import { Wire } from "./wire/wire.js";

interface ServedPlugin {
  readonly handle: bigint;
  readonly importName: string;
  readonly identity: string;
}

/** What the run gives its calls between programs. */
export interface CrossingOptions {
  readonly host: Host;
  readonly standard: Standard;
  readonly plan: HostPlan;
  readonly libraries: readonly LoadedLibrary[];
  readonly log: Logger;
  readonly wake: Wake;
  readonly addonPath: string | undefined;
}

/** Whether the plan has the program serve or use anything between programs. */
export function crosses(plan: HostPlan): boolean {
  return (plan.exports?.length ?? 0) > 0 || (plan.imports?.length ?? 0) > 0;
}

/**
 * The run's calls between programs from its opening to its end, as the C host program carries them: the engine made
 * once the libraries are loaded, or by the first join of a plan that crosses nothing, the exports listened at and the
 * plan's imports connected before its plugins are activated, each import's list awaited, a provider served for each
 * activated plugin implementing an exported capability, and the run's end in rev 48's and rev 59's order: every connect
 * that waits given up, providers withdrawn, the exports' connections ended and their drops' cancels run before the
 * plugins are deactivated, the providers idle after, the imports ended once the plan's plugins were released, every
 * mirror forgotten, and the engine destroyed while the libraries are loaded.
 */
export class Crossing {
  readonly contracts: Contracts;
  readonly imports: Imports;
  readonly mirrors: Mirrors;
  readonly #wire: Wire;
  readonly #host: Host;
  readonly #plan: HostPlan;
  readonly #log: Logger;
  readonly #changes: Changes;
  readonly #exportIds: (number | undefined)[] = [];
  readonly #idle: Promise<void>[] = [];
  readonly #providers: number[] = [];
  readonly #awaitingCancels = new Set<number>();
  readonly #cancelsReported = new Set<number>();

  /** @throws Error when the addon or the standard serves no engine this program can use. */
  constructor({ host, standard, plan, libraries, log, wake, addonPath }: CrossingOptions) {
    this.#host = host;
    this.#plan = plan;
    this.#log = log;
    this.#changes = new Changes(wake, log);
    this.#wire = new Wire(loadWireAddon(addonPath), standard, {
      mirror: (mirror) => this.mirrors.stand(mirror),
      withdrawn: (mirror) => this.mirrors.withdraw(mirror),
      listed: (connection) => this.imports.listed(connection),
      ended: (connection, why, detail, exportId) => {
        this.#awaitingCancels.delete(connection);
        this.#cancelsReported.delete(connection);
        if (exportId === 0) {
          this.imports.ended(connection, why, detail);
          return;
        }
        this.#changes.tell();
        if (!endsInSilence(why)) {
          log.warn(`A connection to an export ended: ${saidDetail(detail)}`);
        }
      },
      cancelsRan: (connection) => this.#cancelsRan(connection),
      log: (level, text) => (level === "info" ? log.info(text) : log.warn(text)),
    });
    this.contracts = new Contracts(this.#wire, libraries, log);
    this.mirrors = new Mirrors(host, this.#wire, log, () => {
      this.imports.noteStanding();
      this.#changes.tell();
    });
    this.imports = new Imports(this.#wire, this.mirrors, log, () => this.#changes.tell());
  }

  /** Listens at each of the plan's exports. What fails is logged and left out. */
  openExports(): void {
    for (const planned of this.#plan.exports ?? []) {
      this.#exportIds.push(this.#listen(planned));
    }
  }

  #listen(planned: PlannedExport): number | undefined {
    if (planned.endpoint === null || planned.endpoint === undefined) {
      this.#log.error("The export at (no endpoint) could not be registered");
      return undefined;
    }
    const listened = this.#wire.listen(planned.capabilities, planned.endpoint, planned.secret);
    planned.secret.fill(0);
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

  /**
   * Connects to each import of the plan before the plan's plugins are activated, and waits until each connect answered
   * or a stop is requested. What fails is logged and left out.
   */
  async connectImports(stopped: () => boolean): Promise<void> {
    (this.#plan.imports ?? []).forEach((planned) => this.#connect(planned));
    await this.#changes.until(() => this.imports.connecting === 0, stopped);
  }

  #connect({ endpoint, secret }: PlannedImport): void {
    if (endpoint === null || endpoint === undefined) {
      this.#log.error("The import from (no endpoint) could not connect: no endpoint was given");
    } else if (!this.imports.connect(endpoint, secret ?? new Uint8Array(0))) {
      this.#log.error(`The import from ${endpoint} could not connect: this program had no memory or no thread for it`);
    }
    secret?.fill(0);
  }

  /** Waits until every import listed and settled its mirrors, or ended, or a stop is requested. */
  awaitImports(stopped: () => boolean): Promise<void> {
    return this.#changes.until(() => this.imports.haveSettled, stopped);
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
    await this.#changes.until(() => this.#awaitingCancels.size === 0, undefined, "The run waits for a provider's cancel of a call a dropped connection was serving");
  }

  /** Waits until every withdrawn provider is idle: every call into it returned, everything it answered released. */
  async awaitIdle(): Promise<void> {
    let idle = false;
    void Promise.all(this.#idle).then(() => {
      idle = true;
      this.#changes.tell();
    });
    await this.#changes.until(() => idle, undefined, "The run waits for a withdrawn provider to be idle");
  }

  /** Ends every import, waits for each to end and every mirror to be forgotten, then closes the engine. */
  async close(): Promise<void> {
    this.imports.endEvery();
    await this.#changes.until(() => this.imports.haveEnded && this.mirrors.allAreGone);
    this.#wire.close();
  }

  #cancelsRan(connection: number): void {
    if (!this.#awaitingCancels.delete(connection)) {
      this.#cancelsReported.add(connection);
    }
    this.#changes.tell();
  }
}
