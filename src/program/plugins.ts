import { lstatSync, readFileSync } from "node:fs";
import { typescriptContract, typescriptContractRevision, type Logger } from "../context/index.js";
import type { Contract, Manifest, OtherPlugin, Refusal } from "../core/index.js";
import { messageOf } from "../host/activation-failure.js";
import { readDescription } from "../host/description/reader.js";
import type { ActivationOutcome, Host, LoadedLibrary, Plugin, PluginAction } from "../host/index.js";
import { entryOnDisk, HostPluginState, type Standard } from "../standard/index.js";
import { alive } from "./alive.js";
import { offersOf, refusedForItsContracts } from "./compatibility.js";
import type { RunProgress } from "./ending.js";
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
  /** What became of it, undefined while it is still to come. */
  state?: HostOutcome["state"];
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
  readonly #progress: RunProgress;
  readonly #scopes: PluginScopes;
  readonly #registered: RunPlugin[] = [];
  /** What every plugin is offered: the language's own contract, the events' and each loaded library's services. */
  #offered: readonly Contract[] = [];

  constructor(host: Host, standard: Standard, entryExport: string, log: Logger, progress: RunProgress) {
    this.#host = host;
    this.#standard = standard;
    this.#entryExport = entryExport;
    this.#log = log;
    this.#progress = progress;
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

  /**
   * Reads every manifest of the plan, then registers each plugin and opens its scope, all before the first activation,
   * since whether one can be given what it needs depends on what the others are offered, those later in the plan too.
   * Answers each plugin, or its outcome when it was refused already, in the plan's order.
   */
  async admitEvery(plan: readonly PlannedPlugin[]): Promise<(RunPlugin | HostOutcome)[]> {
    const read = plan.map(({ manifest }) => this.#read(manifest));
    const admitted: (RunPlugin | HostOutcome)[] = [];
    for (const [place, planned] of plan.entries()) {
      const others = read.flatMap(({ manifest }, other) => (other === place || manifest === undefined ? [] : [manifest]));
      const providedElsewhere = new Set(others.flatMap(({ services }) => services?.provides?.map(({ id }) => id) ?? []));
      admitted.push(await this.#whileActivating(planned, () => this.#admit(planned, read[place]!, providedElsewhere)));
    }
    return admitted;
  }

  /** Runs `step` of the plugin's activation, told as what the run waits on. */
  async #whileActivating<Answer>({ manifest }: PlannedPlugin, step: () => Promise<Answer>): Promise<Answer> {
    this.#progress.waitsOn(`${manifest} has not activated`);
    try {
      return await step();
    } finally {
      this.#progress.waitsOn(undefined);
    }
  }

  async #admit(planned: PlannedPlugin, read: ReadManifest, providedElsewhere: ReadonlySet<string>): Promise<RunPlugin | HostOutcome> {
    const { plugin, detail } = this.#register(planned, read);
    if (plugin === undefined) {
      return { manifest: planned.manifest, state: HostPluginState.Refused, detail: detailOf(detail) };
    }
    const scope = await this.#scopes.open(plugin.handle, planned.manifest, providedElsewhere);
    if ("refused" in scope) {
      plugin.state = HostPluginState.Refused;
      return { manifest: planned.manifest, state: HostPluginState.Refused, detail: detailOf(scope.refused) };
    }
    plugin.scope = scope;
    return plugin;
  }

  /** Activates one admitted plugin, offering it its events from `events`, and answers what became of it. */
  activate(plugin: RunPlugin, events: RunEvents): Promise<HostOutcome> {
    return this.#whileActivating(plugin.planned, () => this.#activateAdmitted(plugin, events));
  }

  async #activateAdmitted(plugin: RunPlugin, events: RunEvents): Promise<HostOutcome> {
    const refused = this.#refusedContracts(plugin) ?? this.#openEvents(plugin, events);
    if (refused !== undefined) {
      this.#releaseScope(plugin);
      plugin.state = HostPluginState.Refused;
      return { manifest: plugin.planned.manifest, state: HostPluginState.Refused, detail: detailOf(refused) };
    }
    const outcome = await this.#activateRegistered(plugin);
    plugin.state = outcome.state;
    if (outcome.state !== HostPluginState.Activated) {
      this.#closeEvents(plugin);
    }
    return outcome;
  }

  /** What the plugin is offered but for what the run's plugins provide. */
  #offeredTo(plugin: RunPlugin): Contract[] {
    return [...this.#offered, ...(plugin.scope?.offers ?? [])];
  }

  /** The other plugins that may bring this run a service: those activated or still to come. */
  #othersOf(asked: RunPlugin): OtherPlugin[] {
    return this.#registered
      .filter((plugin) => plugin !== asked && (plugin.state ?? HostPluginState.Activated) === HostPluginState.Activated)
      .map((plugin) => ({ manifest: plugin.manifest, contracts: this.#offeredTo(plugin), active: plugin.state === HostPluginState.Activated }));
  }

  /** Why the plugin cannot be given what it was built with, or undefined. */
  #refusedContracts(plugin: RunPlugin): string | undefined {
    const offers = { contracts: this.#offeredTo(plugin), complete: true, others: this.#othersOf(plugin) };
    try {
      return refusedForItsContracts(this.#host, plugin.handle, plugin.manifest, offers, this.#log);
    } catch (error) {
      return `what it was built with could not be compared: ${messageOf(error)}`;
    }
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

  /** The program names no well-known service, so a manifest providing an id outside its own namespace is refused by V2. */
  #read(manifest: string): ReadManifest {
    let json: string;
    try {
      json = readFileSync(manifest, "utf8");
    } catch (error) {
      return { unread: `its manifest ${manifest} could not be read: ${messageOf(error)}` };
    }
    const loaded = this.#standard.loadManifest(json, { wellKnownServices: [] });
    return loaded.value === undefined
      ? { unread: loaded.refusal?.detail ?? `the standard refused its manifest ${manifest}` }
      : { manifest: loaded.value };
  }

  #register(planned: PlannedPlugin, { manifest, unread }: ReadManifest): Registered {
    if (manifest === undefined) {
      return { detail: unread };
    }
    const entry = entryOnDisk(planned.entry, isRegularFile(planned.entry), this.#entryExport);
    const answer = alive(this.#host.register(manifest, entry));
    if (answer.plugin === undefined) {
      return { detail: answer.refusal.detail ?? `the core refused to register it, code ${answer.refusal.code}` };
    }
    const plugin: RunPlugin = { planned, handle: answer.plugin, manifest, entry };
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
      return manifest === undefined || plugin.state !== HostPluginState.Activated ? [] : [{ handle: plugin.handle, importName: manifest.importName, identity: manifest.identity ?? manifest.importName }];
    });
  }

  /** The object the plugin whose manifest's `importName` is `importName` itself registered under `id`, or undefined. */
  serviceOf(importName: string, id: string): unknown {
    const plugin = this.#registered.find((registered) => this.#host.plugin(registered.handle)?.manifest.importName === importName);
    return plugin === undefined ? undefined : this.#host.serviceRegisteredBy(plugin.handle, id);
  }

  #activated(manifest: string): RunPlugin | undefined {
    return this.#registered.find((plugin) => plugin.planned.manifest === manifest && plugin.state === HostPluginState.Activated);
  }

  /**
   * Releases every plugin registered, the last first, then its scope, and then forgets its events, each whatever
   * became of the one before.
   */
  async releaseEvery(): Promise<void> {
    for (const plugin of [...this.#registered].reverse()) {
      this.#progress.waitsOn(`${plugin.planned.manifest} has not left`);
      await this.#host.release(plugin.handle).catch((error: unknown) => this.#log.error(`${plugin.planned.manifest} could not be released.`, error));
      this.#releaseScope(plugin);
      try {
        plugin.events?.forget();
      } catch (error) {
        this.#log.error(`The events of ${plugin.planned.manifest} could not be forgotten.`, error);
      }
    }
    this.#progress.waitsOn(undefined);
  }
}
