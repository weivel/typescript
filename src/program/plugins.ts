import { lstatSync, readFileSync } from "node:fs";
import { typescriptContract, typescriptContractRevision, type Logger } from "../context/index.js";
import type { Contract, Manifest, Refusal } from "../core/index.js";
import { messageOf } from "../host/activation-failure.js";
import { readDescription } from "../host/description/reader.js";
import type { ActivationOutcome, Host, LoadedLibrary, Plugin, PluginAction } from "../host/index.js";
import { entryOnDisk, HostPluginState, type Standard } from "../standard/index.js";
import { alive } from "./alive.js";
import { offersOf, offersOfPlugins, refusedForItsContracts } from "./compatibility.js";
import type { PluginEvents, RunEvents } from "./events.js";
import { isSet, type HostOutcome, type PlannedPlugin } from "./model.js";
import { textForC } from "./provider.js";
import { PluginScopes, type OpenedScope } from "./scopes.js";

interface RunPlugin {
  readonly planned: PlannedPlugin;
  readonly handle: bigint;
  readonly manifest: Manifest;
  readonly entry: Plugin;
  /** Its scope, once opened. */
  scope?: OpenedScope;
  /** Its own `weivel.events`, once made, when its manifest declares any event. */
  events?: PluginEvents;
}

/** A manifest of the plan as the standard read it, or why it could not be read. */
type ReadManifest = { readonly manifest: Manifest; readonly unread?: undefined } | { readonly manifest?: undefined; readonly unread: string };

type Registered = { readonly plugin: RunPlugin; readonly detail?: undefined } | { readonly plugin?: undefined; readonly detail: string };

/** The standard's test of an entry, a regular file reached through no link, for the last step of its path. */
function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** A reason as an outcome's detail: set and not empty whenever a reason was given. */
function detailOf(reason: string | null | undefined): string | null {
  return reason === null || reason === undefined || reason === "" ? null : textForC(reason);
}

/**
 * The plan's plugins as one run activates them: each registered from its manifest, its scope opened, and activated
 * alone, in the plan's order, the next one's scope opened only once the activation before it ended; every one
 * released on the way out, then its scope.
 */
export class PluginRun {
  readonly #host: Host;
  readonly #standard: Standard;
  readonly #entryExport: string;
  readonly #log: Logger;
  readonly #scopes: PluginScopes;
  readonly #registered: RunPlugin[] = [];
  /** Every manifest of the plan, by its path, read before the first activation. */
  readonly #manifests = new Map<string, ReadManifest>();
  readonly #outcomes = new Map<string, HostOutcome>();
  /** What every plugin is offered: the language's own contract, the events' and each loaded library's services. */
  #offered: readonly Contract[] = [];

  constructor(host: Host, standard: Standard, entryExport: string, log: Logger) {
    this.#host = host;
    this.#standard = standard;
    this.#entryExport = entryExport;
    this.#log = log;
    this.#scopes = new PluginScopes(host, standard.serviceIds, log);
  }

  /** Asks each plugin's scope of the first of the run's `libraries` that serves `weivel.scope`, and offers their services. */
  askScopesOf(libraries: readonly LoadedLibrary[]): void {
    this.#scopes.askOf(libraries);
    const { host, scope, events } = this.#standard.serviceIds;
    const eventsRevision = readDescription(this.#standard.eventsDescription()).revision;
    this.#offered = [
      { id: typescriptContract, revision: typescriptContractRevision },
      ...(eventsRevision > 0 ? [{ id: events, revision: eventsRevision }] : []),
      ...offersOf(libraries, [host, scope, events]),
    ];
  }

  /** Reads every manifest of the plan before the first activation, since a plugin may need what a later one provides. */
  readManifests(plugins: readonly PlannedPlugin[]): void {
    for (const { manifest } of plugins) {
      this.#manifests.set(manifest, this.#read(manifest));
    }
  }

  /** Activates one plugin of the plan, offering it its events from `events`, and answers what became of it. */
  async activate(planned: PlannedPlugin, events: RunEvents): Promise<HostOutcome> {
    const outcome = await this.#activate(planned, events);
    this.#outcomes.set(planned.manifest, outcome);
    return outcome;
  }

  async #activate(planned: PlannedPlugin, events: RunEvents): Promise<HostOutcome> {
    const registered = this.#register(planned);
    if (registered.plugin === undefined) {
      return { manifest: planned.manifest, state: HostPluginState.Refused, detail: detailOf(registered.detail) };
    }
    const plugin = registered.plugin;
    const scope = await this.#scopes.open(plugin.handle, planned.manifest);
    if ("refused" in scope) {
      return { manifest: planned.manifest, state: HostPluginState.Refused, detail: detailOf(scope.refused) };
    }
    plugin.scope = scope;
    const refused = this.#refusedContracts(plugin, scope) ?? this.#openEvents(plugin, events);
    if (refused !== undefined) {
      this.#releaseScope(plugin);
      return { manifest: planned.manifest, state: HostPluginState.Refused, detail: detailOf(refused) };
    }
    const outcome = await this.#activateRegistered(plugin);
    if (outcome.state !== HostPluginState.Activated) {
      this.#closeEvents(plugin);
    }
    return outcome;
  }

  /** Why the plugin cannot be given what it was built with, or undefined. */
  #refusedContracts(plugin: RunPlugin, scope: OpenedScope): string | undefined {
    const own = [...this.#offered, ...scope.offers];
    try {
      return refusedForItsContracts(this.#host, plugin.handle, plugin.manifest, [...own, ...offersOfPlugins(this.#othersOf(plugin), own)], this.#log);
    } catch (error) {
      return `what it was built with could not be compared: ${messageOf(error)}`;
    }
  }

  /** The manifests of the other plugins that may bring this run a service: those activated or still to come. */
  #othersOf(plugin: RunPlugin): Manifest[] {
    return [...this.#manifests].flatMap(([path, { manifest }]) => {
      const state = this.#outcomes.get(path)?.state ?? HostPluginState.Activated;
      return manifest === undefined || path === plugin.planned.manifest || state !== HostPluginState.Activated ? [] : [manifest];
    });
  }

  /** Offers the plugin its own events when it declares any; answers why they could not be, or undefined. */
  #openEvents(plugin: RunPlugin, events: RunEvents): string | undefined {
    try {
      plugin.events = events.open(plugin.handle);
      return undefined;
    } catch (error) {
      return messageOf(error);
    }
  }

  #closeEvents(plugin: RunPlugin): void {
    try {
      plugin.events?.close();
    } catch (error) {
      this.#log.error(`The events of ${plugin.planned.manifest} could not be closed.`, error);
    }
  }

  #releaseScope(plugin: RunPlugin): void {
    const scope = plugin.scope;
    plugin.scope = undefined;
    try {
      scope?.release();
    } catch (error) {
      this.#log.error(`The scope of ${plugin.planned.manifest} could not be released.`, error);
    }
  }

  #read(manifest: string): ReadManifest {
    let json: string;
    try {
      json = readFileSync(manifest, "utf8");
    } catch (error) {
      return { unread: `its manifest ${manifest} could not be read: ${messageOf(error)}` };
    }
    const loaded = this.#standard.loadManifest(json);
    return loaded.value === undefined
      ? { unread: loaded.refusal?.detail ?? `the standard refused its manifest ${manifest}` }
      : { manifest: loaded.value };
  }

  #register(planned: PlannedPlugin): Registered {
    const { manifest, unread } = this.#manifests.get(planned.manifest) ?? this.#read(planned.manifest);
    if (manifest === undefined) {
      return { detail: unread };
    }
    const entry = entryOnDisk(planned.entry, isRegularFile(planned.entry), this.#entryExport);
    const answer = alive(this.#host.register(manifest, entry));
    if (answer.plugin === undefined) {
      return { detail: answer.refusal.detail ?? `the core refused to register it, code ${answer.refusal.code}` };
    }
    const plugin = { planned, handle: answer.plugin, manifest, entry };
    this.#registered.push(plugin);
    return { plugin };
  }

  async #activateRegistered(plugin: RunPlugin): Promise<HostOutcome> {
    const started = alive(this.#host.activate([plugin.handle]));
    if (started.refusal !== undefined) {
      return this.#refused(plugin, started.refusal);
    }
    const planRefusal = started.plan.refusals.find((refused) => refused.plugin === plugin.handle);
    if (planRefusal !== undefined) {
      return this.#refused(plugin, planRefusal.refusal);
    }
    const [outcome] = await started.outcomes;
    return outcome === undefined ? this.#refused(plugin, undefined) : this.#outcomeOf(plugin, outcome);
  }

  #refused(plugin: RunPlugin, refusal: Refusal | undefined): HostOutcome {
    return { manifest: plugin.planned.manifest, state: HostPluginState.Refused, detail: detailOf(refusal?.detail) };
  }

  /** @implNote A plugin quarantined for what its activate threw keeps the reason in its ledger row, not its outcome. */
  #outcomeOf(plugin: RunPlugin, outcome: ActivationOutcome): HostOutcome {
    const manifest = plugin.planned.manifest;
    if (outcome.state === "active") {
      return { manifest, state: HostPluginState.Activated, detail: null };
    }
    if (outcome.state === "refused") {
      return this.#refused(plugin, outcome.refusal);
    }
    const reason = outcome.refusal?.detail ?? this.#ledgerReason(plugin.handle);
    return { manifest, state: HostPluginState.Failed, detail: detailOf(reason) };
  }

  #ledgerReason(handle: bigint): string | null {
    const ledger = alive(this.#host.ledger());
    return ledger.rows.find((row) => row.plugin === handle)?.refusal.detail ?? null;
  }

  /** The action `name` of the plugin whose manifest the plan names `manifest`, or why there is none to run. */
  actionOf(manifest: string | null | undefined, name: string | null | undefined): PluginAction | string {
    if (!isSet(manifest) || !isSet(name)) {
      return "the plan names no action to run";
    }
    const plugin = this.#activated(manifest);
    if (plugin === undefined) {
      return `the plugin ${manifest} was not activated`;
    }
    const actions = plugin.entry.actions;
    const action = actions !== undefined && Object.hasOwn(actions, name) ? actions[name] : undefined;
    return typeof action === "function" ? action : `the plugin ${manifest} offers no action ${name}`;
  }

  /**
   * The method `method` of the service object the plugin whose manifest the plan names `manifest` itself registered
   * under `service`, or why there is none to run; the entry's actions are never read.
   */
  methodOf(manifest: string | null | undefined, service: string, method: string): PluginAction | string {
    if (!isSet(manifest)) {
      return "the plan names no action to run";
    }
    const plugin = this.#activated(manifest);
    if (plugin === undefined) {
      return `the plugin ${manifest} was not activated`;
    }
    const object = this.#host.serviceRegisteredBy(plugin.handle, service);
    if ((typeof object !== "object" && typeof object !== "function") || object === null) {
      return `the plugin ${manifest} does not provide ${service}`;
    }
    const offered = (object as Readonly<Record<string, unknown>>)[method];
    if (typeof offered !== "function") {
      return `the service ${service} of ${manifest} offers no method ${method}`;
    }
    return (actionArguments) => offered.call(object, actionArguments);
  }

  /** Every plugin the run activated, by handle, import name and identity (the import name when it carries none). */
  activated(): { handle: bigint; importName: string; identity: string }[] {
    return this.#registered.flatMap((plugin) => {
      const manifest = this.#host.plugin(plugin.handle)?.manifest;
      const state = this.#outcomes.get(plugin.planned.manifest)?.state;
      return manifest === undefined || state !== HostPluginState.Activated ? [] : [{ handle: plugin.handle, importName: manifest.importName, identity: manifest.identity ?? manifest.importName }];
    });
  }

  /** The object the plugin whose manifest's `importName` is `importName` itself registered under `id`, or undefined. */
  serviceOf(importName: string, id: string): unknown {
    const plugin = this.#registered.find((registered) => this.#host.plugin(registered.handle)?.manifest.importName === importName);
    return plugin === undefined ? undefined : this.#host.serviceRegisteredBy(plugin.handle, id);
  }

  #activated(manifest: string): RunPlugin | undefined {
    const plugin = this.#registered.find((registered) => registered.planned.manifest === manifest);
    return plugin !== undefined && this.#outcomes.get(manifest)?.state === HostPluginState.Activated ? plugin : undefined;
  }

  /**
   * Releases every plugin registered, the last first, then its scope, and then forgets its events, each whatever
   * became of the one before.
   */
  async releaseEvery(): Promise<void> {
    for (const plugin of [...this.#registered].reverse()) {
      await this.#host.release(plugin.handle).catch((error: unknown) => this.#log.error(`${plugin.planned.manifest} could not be released.`, error));
      this.#releaseScope(plugin);
      try {
        plugin.events?.forget();
      } catch (error) {
        this.#log.error(`The events of ${plugin.planned.manifest} could not be forgotten.`, error);
      }
    }
  }
}
