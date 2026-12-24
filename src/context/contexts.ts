import type { Core, CoreEvent, EventDispatcher, Manifest } from "../core/index.js";
import { HOST } from "../core/index.js";
import { systemClock, type Clock } from "../timer/index.js";
import { createCapabilities, provideCapability } from "./capabilities.js";
import { requireEnums } from "./described-enums.js";
import { handleEvent } from "./event-handlers.js";
import type { CapabilityType, Logger, PluginContext, PluginEventListener, RegisterOptions, ServiceType } from "./model.js";
import { createServices, registerService } from "./services.js";
import { ContextState, ensureAttached, type Attachment, type PublishedContract } from "./state.js";

export interface PluginContextsOptions {
  /** The time handed to the core with a want or a capacity answer; the timer's clock by default. */
  readonly clock?: Clock;
  /** Where what goes wrong in an object the host itself offered is logged; the console by default. */
  readonly log?: Logger;
  /** The import name of a plugin, as a refusal names it; undefined for one the host does not know. */
  readonly nameOf?: (plugin: bigint) => string | undefined;
}

/** One id the host offers plugins one by one: the one registration under the host, and each plugin's object. */
interface PluginOffers {
  readonly objects: Map<bigint, unknown>;
  readonly unregister: () => void;
}

export const consoleLogger: Logger = {
  debug: (message) => console.debug(message),
  info: (message) => console.info(message),
  warn: (message) => console.warn(message),
  error: (message, cause) => (cause === undefined ? console.error(message) : console.error(message, cause)),
};

/**
 * The contexts of every plugin of one core, and the objects behind the core's handles that they share.
 *
 * @remarks The host routes every event the core dispatches to `receive`, builds a plugin's context with `create`
 * once the core has opened the plugin, and calls `forget` once the core has forgotten it.
 */
export class PluginContexts {
  readonly #state: ContextState;
  readonly #pluginOffers = new Map<string, PluginOffers>();
  readonly #nameOf: (plugin: bigint) => string | undefined;

  /** Hand every event the core dispatches to this, in the core's order. */
  readonly receive: EventDispatcher = (event: CoreEvent) => this.#state.receive(event);

  constructor(core: Core, options: PluginContextsOptions = {}) {
    const hostLog = options.log ?? consoleLogger;
    this.#nameOf = options.nameOf ?? (() => undefined);
    this.#state = new ContextState(core, options.clock ?? systemClock, hostLog, (event) => handleEvent(this.#state, event));
    this.#state.plugins.set(HOST, {
      log: hostLog,
      eventListeners: new Set(),
      handles: new Set(),
      attachment: { plugin: HOST, detached: false },
      madeAfter: 0,
    });
  }

  /**
   * Runs `step` once every event the core has drained so far has reached the contexts and been handled, so a step
   * that ends a plugin's entries never runs ahead of the events its own call queued for it.
   */
  whenEventsHandled(step: () => void): void {
    this.#state.core.whenDispatched(() => this.#state.whenHandled(step));
  }

  /**
   * Builds the context of a plugin, its log forwarded to `log`, no later than the host opens it. No event the core
   * drained before this reaches it.
   */
  create(plugin: bigint, manifest: Manifest, log: Logger): PluginContext {
    const eventListeners = new Set<PluginEventListener>();
    const attachment: Attachment = { plugin, detached: false };
    const madeAfter = this.#state.core.drainedCount;
    this.#state.plugins.set(plugin, { log, eventListeners, handles: new Set(), attachment, madeAfter });
    return {
      capabilities: createCapabilities(this.#state, attachment),
      capability: <Implementation>(id: string): CapabilityType<Implementation> => ({ id }),
      events: {
        listen: (listener) => {
          eventListeners.add(listener);
          return () => eventListeners.delete(listener);
        },
      },
      log,
      manifest,
      provide: (type, implementation) => {
        ensureAttached(attachment);
        provideCapability(this.#state, plugin, type.id, implementation);
      },
      requireEnums,
      service: <Service>(id: string): ServiceType<Service> => ({ id }),
      services: createServices(this.#state, attachment),
    };
  }

  /**
   * Publishes the contract a loaded library declares for `capability`, so a provide of it is checked against
   * its operations, and its enums are answered to `capabilities.enumsOf`; the answer withdraws it.
   *
   * @throws Error when a contract for `capability` is already published.
   */
  publishContract(capability: string, contract: PublishedContract): () => void {
    if (this.#state.contracts.has(capability)) {
      throw new Error(`A contract for ${capability} is already published by a loaded library.`);
    }
    this.#state.contracts.set(capability, contract);
    return () => this.#state.contracts.delete(capability);
  }

  /**
   * Registers a service the host itself supplies, under WEIVEL_HOST; the answer unregisters it. With `whenReleased`
   * it is registered awaiting releases, and `whenReleased` is called once every holding of it has ended since it was
   * unregistered.
   *
   * @throws RefusalError when the core refuses it.
   */
  registerHostService<Service>(
    type: ServiceType<Service>,
    service: Service,
    options: RegisterOptions = {},
    whenReleased?: () => void,
  ): () => void {
    return registerService(this.#state, HOST, type.id, service, {
      capacity: options.capacity,
      ...(whenReleased === undefined ? {} : { whenReleased }),
    });
  }

  /**
   * Offers `service` under `id` to `plugin` alone; the answer withdraws it. Every plugin offered an id shares one
   * registration under WEIVEL_HOST, made with the first offer and unregistered with the last withdrawal, so the core
   * decides reach as for any host service, and each plugin that reaches it gets its own object; one offered nothing
   * under an id another plugin is offered gets nothing from a `get`, a settled want or a watch.
   *
   * @implNote The core announces the registration once, when the first offer makes it, so a want or a watch of a
   * plugin offered the id only later, or never, settles or hears `register` with nothing: a plugin whose scope left an
   * id out and that wants or watches it while it activates is answered nothing once a later plugin's offer makes the
   * shared registration. A core-level offer to one plugin is what would end this.
   * @throws Error for an id registered for every plugin, or one already offered to `plugin`; RefusalError when the
   * core refuses the registration.
   */
  registerPluginService<Service>(plugin: bigint, type: ServiceType<Service>, service: Service): () => void {
    const existing = this.#pluginOffers.get(type.id);
    if (existing?.objects.has(plugin) === true) {
      throw new Error(`${type.id} is already offered to ${this.#named(plugin)}.`);
    }
    const offers = existing ?? this.#firstOffer(type.id, plugin, service);
    offers.objects.set(plugin, service);
    let offered = true;
    return () => {
      if (offered) {
        offered = false;
        this.#withdraw(type.id, offers, plugin);
      }
    };
  }

  /** Answers `plugin` nothing under the service `id` from now on: a get, a settled want and a watch get nothing. */
  withholdFrom(plugin: bigint, id: string): void {
    this.#state.withhold(plugin, id);
  }

  /** @implNote The object is in place before the registration is made, since the core settles a waiting want inside that call. */
  #firstOffer(id: string, plugin: bigint, service: unknown): PluginOffers {
    const registrant = this.#registrant(id);
    if (registrant === HOST) {
      throw new Error(`${id} is registered for every plugin, so it may not be offered to one plugin alone.`);
    }
    if (registrant !== undefined) {
      throw new Error(`${id} is registered by ${this.#named(registrant)}, so it may not be offered to another plugin alone.`);
    }
    const objects = new Map<bigint, unknown>([[plugin, service]]);
    const offers = { objects, unregister: registerService(this.#state, HOST, id, undefined, { offeredTo: objects }) };
    this.#pluginOffers.set(id, offers);
    return offers;
  }

  #withdraw(id: string, offers: PluginOffers, plugin: bigint): void {
    offers.objects.delete(plugin);
    if (offers.objects.size === 0 && this.#pluginOffers.get(id) === offers) {
      this.#pluginOffers.delete(id);
      offers.unregister();
    }
  }

  /** Whether some plugin is offered an object of its own under `id`. */
  offersToPlugins(id: string): boolean {
    return this.#pluginOffers.has(id);
  }

  /** Whether a registration under `id` that the core has not ended is live, a plugin's or the host's. */
  registers(id: string): boolean {
    return this.#registrant(id) !== undefined;
  }

  /** The owner of a registration under `id` that the core has not ended, a plugin or the host; undefined for none. */
  #registrant(id: string): bigint | undefined {
    for (const [registration, offered] of this.#state.services.entries()) {
      if (offered.id === id && !this.#state.hasEnded(registration)) {
        return offered.owner;
      }
    }
    return undefined;
  }

  #named(plugin: bigint): string {
    const name = this.#nameOf(plugin);
    return name === undefined ? `the plugin of handle ${plugin}` : `the plugin ${name}`;
  }

  /**
   * The object `owner` itself registered under `id` and the core has not ended, or undefined: a registration under the
   * id by another plugin or the host is never answered.
   */
  registeredBy(owner: bigint, id: string): unknown {
    for (const [registration, offered] of this.#state.services.entries()) {
      if (offered.owner === owner && offered.id === id && !this.#state.hasEnded(registration)) {
        return offered.object;
      }
    }
    return undefined;
  }

  /** The implementation `owner` itself provided of the capability `id` and the core has not ended, or undefined. */
  providedBy(owner: bigint, id: string): object | undefined {
    for (const [implementation, offered] of this.#state.implementations.entries()) {
      if (offered.owner === owner && offered.id === id && !this.#state.hasEnded(implementation)) {
        return offered.object as object;
      }
    }
    return undefined;
  }

  /** What `plugin` holds for the implementation handle the core handed it, or undefined once revoked. */
  held(plugin: bigint, implementation: bigint): unknown {
    return this.#state.holdings.lookup(plugin, implementation)?.implementation;
  }

  /**
   * Ends the entries of a plugin the core has released or quarantined, once the events its release or quarantine
   * call queued have been handled: every registration, implementation and watch the core ended with it, every revoked
   * holding the core ended with it, and every registration it made awaiting releases, so a release event queued
   * after those events reaches no one. Their disposers then ask the core nothing, and their objects stay answerable
   * only to the events the core queued before.
   */
  stopped(plugin: bigint): void {
    const state = this.#state.plugins.get(plugin);
    if (state === undefined || plugin === HOST) {
      return;
    }
    for (const handle of [...state.handles]) {
      this.#state.markEnded(plugin, handle);
      this.#state.dropWatch(handle);
    }
    this.#state.dropRevokedHoldingsOf(plugin);
    this.#state.dropAwaitingReleasesOf(plugin);
    this.#state.dropEndedWhenIdle();
  }

  /** How many live handles of the plugin the contexts track: what `forget` would drop. */
  tracked(plugin: bigint): number {
    return this.#state.plugins.get(plugin)?.handles.size ?? 0;
  }

  /**
   * Detaches the context of a plugin the core has forgotten and drops every object behind its handles. A want still
   * pending stays until the core's settlement of it is dispatched, which its release or the late want itself queued.
   */
  forget(plugin: bigint): void {
    const forgotten = this.#state.plugins.get(plugin);
    if (forgotten === undefined || plugin === HOST) {
      return;
    }
    forgotten.attachment.detached = true;
    this.#state.dropRevokedHoldingsOf(plugin);
    this.#state.dropAwaitingReleasesOf(plugin);
    this.#state.dropWithheldFrom(plugin);
    for (const handle of forgotten.handles) {
      this.#state.services.drop(handle);
      this.#state.implementations.drop(handle);
      this.#state.watches.drop(handle);
    }
    this.#state.plugins.delete(plugin);
  }
}
