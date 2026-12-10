import type { Logger } from "../context/index.js";
import { Status } from "../core/constants.js";
import type { EventDeclarations } from "../core/index.js";
import { messageOf } from "../host/activation-failure.js";
import {
  bindDefinitionSynchronously,
  DescribedCallError,
  none,
  type DescribedHandle,
  type Host,
  type NativeValue,
  type SynchronousBoundDefinition,
} from "../host/index.js";
import { ServiceRefusal, type EventBus, type EventListener, type Events, type EventSubscription, type HeardEvent, type Standard } from "../standard/index.js";
import { alive } from "./alive.js";
import type { Waking } from "./stop-request.js";

/** The bus's wake as the serving run reads it: a flag the wake sets, and a promise settling when it does. */
class Wake implements Waking {
  #woken = false;
  #arrived: (() => void) | undefined;

  signal(): void {
    this.#woken = true;
    this.#arrived?.();
    this.#arrived = undefined;
  }

  take(): boolean {
    const woken = this.#woken;
    this.#woken = false;
    return woken;
  }

  arrived(): Promise<void> {
    if (this.#woken) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#arrived = resolve;
    });
  }
}

/** An event as the description reads it, its payload left out when nothing was published. */
interface DescribedEvent {
  readonly topic: string;
  readonly publisher: string;
  readonly payload?: NativeValue;
  readonly dropped: number | bigint;
}

/** Runs `call`, answering a refusal the bus made as the ServiceRefusal the plugin-facing API throws. */
function refusedAs<Result>(call: () => Result): Result {
  try {
    return call();
  } catch (error) {
    if (error instanceof DescribedCallError && error.status === Status.Refused) {
      throw new ServiceRefusal(error.detail ?? error.message, error.fix ?? "");
    }
    throw error;
  }
}

/**
 * One plugin's `weivel.events` as the plugin sees it: the bus's definition made for it, bound through the standard's
 * description, behind the typed Events. Once the program forgets it, every subscription the plugin still holds is
 * released, and any later call throws rather than reaching what the bus freed.
 */
class OfferedEvents implements Events {
  readonly #bound: SynchronousBoundDefinition;
  readonly #log: Logger;
  readonly #held = new Set<DescribedHandle>();
  #forgotten = false;

  constructor(bound: SynchronousBoundDefinition, log: Logger) {
    this.#bound = bound;
    this.#log = log;
  }

  publish(topic: string, payload?: NativeValue): void {
    this.#refuseForgotten();
    refusedAs(() => this.#bound.publish!({ topic, payload: payload === undefined ? none : payload }));
  }

  subscribe(topic: string, listener: EventListener): EventSubscription {
    this.#refuseForgotten();
    if (typeof listener !== "function") {
      throw new TypeError(`A listener of ${topic} is a function.`);
    }
    const hear = ({ event }: { event: DescribedEvent }): number => this.#hear(listener, event);
    const handle = refusedAs(() => this.#bound.subscribe!({ topic, listener: { hear } })) as DescribedHandle;
    this.#held.add(handle);
    return Object.freeze({ release: () => this.#release(handle) });
  }

  /** Releases every subscription the plugin still holds, and refuses every later call. */
  forget(): void {
    this.#forgotten = true;
    for (const handle of [...this.#held]) {
      this.#release(handle);
    }
  }

  #release(handle: DescribedHandle): void {
    if (this.#held.delete(handle)) {
      handle.release();
    }
  }

  /** @implNote The answer is advisory, as `events.h` says, so a listener that throws is logged and answered REFUSED. */
  #hear(listener: EventListener, event: DescribedEvent): number {
    const heard: HeardEvent = { topic: event.topic, publisher: event.publisher, payload: event.payload, dropped: event.dropped };
    try {
      listener(heard);
      return Status.Ok;
    } catch (error) {
      this.#log.error(`A listener of ${event.topic} threw: ${messageOf(error)}`, error);
      return Status.Refused;
    }
  }

  #refuseForgotten(): void {
    if (this.#forgotten) {
      throw new Error("These events were forgotten with their plugin, so nothing reaches them any more.");
    }
  }
}

/** One plugin's events while the run holds them: offered to it alone until closed, and freed once forgotten. */
export interface PluginEvents {
  /** Withdraws the offer and closes the plugin's events, so its subscriptions hear nothing more; it may be called again. */
  close(): void;
  /** Closes the plugin's events if they are open, releases what it still holds of them, and frees them; once. */
  forget(): void;
}

/**
 * The run's one event bus: it makes each plugin declaring events its own `weivel.events`, offered to that plugin
 * alone, and delivers only when the program asks, on the program's own thread.
 */
export class RunEvents {
  readonly #standard: Standard;
  readonly #host: Host;
  readonly #log: Logger;
  readonly #bus: EventBus;
  readonly #wake = new Wake();
  readonly #eventsId: string;

  /** @throws EventBusError for a capacity the bus refuses, which ends the run as a malformed plan does. */
  constructor(standard: Standard, host: Host, queueCapacity: number, log: Logger) {
    this.#standard = standard;
    this.#host = host;
    this.#log = log;
    this.#eventsId = standard.serviceIds.events;
    this.#bus = standard.createEventBus({ queueCapacity, wake: () => this.#wake.signal() });
  }

  /**
   * Makes the registered `plugin` its own `weivel.events` and offers it to that plugin alone, when its manifest
   * declares any event; answers undefined, offering nothing, when it declares none.
   *
   * @throws Error, the bus's definition forgotten again, when the events cannot be made or offered.
   */
  open(plugin: bigint): PluginEvents | undefined {
    const row = alive(this.#host.ledger()).rows.find((candidate) => candidate.plugin === plugin);
    if (row === undefined) {
      throw new Error("its declared events could not be read");
    }
    if (!declaresEvents(row.events)) {
      return undefined;
    }
    const definition = this.#bus.open(row.identity ?? row.importName ?? "", row.events);
    try {
      return this.#offer(plugin, definition);
    } catch (error) {
      this.#bus.forget(definition);
      throw new Error(`its events could not be offered to it: ${messageOf(error)}`, { cause: error });
    }
  }

  #offer(plugin: bigint, definition: object): PluginEvents {
    const bound = bindDefinitionSynchronously(definition, this.#standard.eventsDescription(), (description, answered) =>
      this.#standard.checkDescription(description, answered),
    );
    const offered = new OfferedEvents(bound, this.#log);
    let withdraw: (() => void) | undefined = alive(this.#host.registerPluginService(plugin, { id: this.#eventsId }, offered));
    let forgotten = false;
    const close = (): void => {
      withdraw?.();
      withdraw = undefined;
      this.#bus.close(definition);
    };
    return {
      close,
      forget: () => {
        if (forgotten) {
          return;
        }
        forgotten = true;
        withdraw?.();
        withdraw = undefined;
        offered.forget();
        this.#bus.forget(definition);
      },
    };
  }

  /** Delivers on this thread what the bus held when the call began, logging a delivery the bus refused. */
  deliver(): void {
    try {
      this.#bus.deliver();
    } catch (error) {
      this.#log.error(`The events could not be delivered: ${messageOf(error)}`, error);
    }
  }

  /** What wakes a serving run: the bus, when a queue goes from empty to holding an event or a delivery leaves events. */
  get waking(): Waking {
    return this.#wake;
  }

  /** Frees the bus, once every plugin's events were forgotten, logging rather than throwing what goes wrong. */
  destroy(): void {
    try {
      this.#bus.destroy();
    } catch (error) {
      this.#log.error(`The event bus could not be destroyed: ${messageOf(error)}`, error);
    }
  }
}

function declaresEvents(events: EventDeclarations): boolean {
  return (events.publishes?.length ?? 0) > 0 || (events.subscribes?.length ?? 0) > 0;
}

/** Lets the event loop turn once, so a run woken without end still reads its timers, its stop request and its I/O. */
export function letTheLoopTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
