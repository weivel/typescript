import koffi from "koffi";
import { Status } from "../core/constants.js";
import { textForC } from "../core/text.js";
import { encodeEventDeclarations, type EventDeclarations } from "../core/values.js";
import { standardSizeOf, type StandardFunctions } from "./declarations.js";

const wakePrototype = koffi.proto("void", ["void *"]);

/** A call on the bus that did not answer OK: the caller's mistake, or memory running out. */
export class EventBusError extends Error {
  readonly status: number;

  constructor(call: string, status: number) {
    super(`${call} answered status ${status}.`);
    this.name = "EventBusError";
    this.status = status;
  }
}

/** How a bus is made: each subscription's queue, 0 meaning the standard's default, and what it calls to wake the program. */
export interface EventBusOptions {
  readonly queueCapacity: number;
  /**
   * Called when a subscription's queue goes from empty to holding an event, and when a delivery leaves events queued.
   * It only signals: delivering from it is refused.
   */
  readonly wake: () => void;
}

/**
 * The standard's event bus (`weivel/event_bus.h`), bound: it makes each plugin its own `weivel.events` definition and
 * delivers on the thread that calls `deliver`, which every listener is heard on.
 *
 * @implNote `wake` is a koffi registered callback. On the program's thread, which is where a JavaScript plugin
 * publishes, koffi runs it at once; from any other thread koffi relays it to the event loop through its thread-safe
 * function and holds that thread until the loop has run it. That is safe because the bus calls `wake` outside its
 * lock and the program never waits on a publishing thread, and the wake only sets a flag and settles a promise.
 */
export class EventBus {
  readonly #functions: StandardFunctions;
  readonly #wake: koffi.IKoffiRegisteredCallback;
  #bus: unknown;

  /** @throws EventBusError for a capacity the bus refuses, the wake already let go. */
  constructor(functions: StandardFunctions, options: EventBusOptions) {
    this.#functions = functions;
    this.#wake = koffi.register(() => options.wake(), koffi.pointer(wakePrototype));
    const made: unknown[] = [null];
    const status = functions.weivel_standard_event_bus_create(
      { size: standardSizeOf("weivel_standard_event_bus_options"), queue_capacity: options.queueCapacity, wake: this.#wake, wake_context: null },
      made,
    ) as number;
    if (status !== Status.Ok) {
      koffi.unregister(this.#wake);
      throw new EventBusError("weivel_standard_event_bus_create", status);
    }
    this.#bus = made[0];
  }

  /**
   * Makes the `weivel.events` definition of the plugin `publisher`, publishing and subscribing only on the topics
   * `declarations` lists; it stays valid until `forget`.
   *
   * @throws EventBusError for an empty publisher or a topic the bus refuses.
   */
  open(publisher: string, declarations: EventDeclarations): object {
    const opened: unknown[] = [null];
    this.#check("weivel_standard_event_bus_open", this.#functions.weivel_standard_event_bus_open(this.#live(), textForC(publisher), encodeEventDeclarations(declarations), opened));
    return opened[0] as object;
  }

  /** Ends every subscription of `definition` and refuses its later publishes and subscribes. */
  close(definition: object): void {
    this.#check("weivel_standard_event_bus_close", this.#functions.weivel_standard_event_bus_close(this.#live(), definition));
  }

  /** Frees what is left of `definition`, once nothing can call it or a subscription it made any more. */
  forget(definition: object): void {
    this.#check("weivel_standard_event_bus_forget", this.#functions.weivel_standard_event_bus_forget(this.#live(), definition));
  }

  /** Delivers on this thread every event queued when the call began. */
  deliver(): void {
    this.#check("weivel_standard_event_bus_deliver", this.#functions.weivel_standard_event_bus_deliver(this.#live()));
  }

  /** Frees the bus and everything it holds, and lets its wake go; a later call is refused. */
  destroy(): void {
    if (this.#bus === null) {
      return;
    }
    this.#functions.weivel_standard_event_bus_destroy(this.#bus);
    this.#bus = null;
    koffi.unregister(this.#wake);
  }

  #live(): unknown {
    if (this.#bus === null) {
      throw new Error("The event bus was destroyed.");
    }
    return this.#bus;
  }

  #check(call: string, status: unknown): void {
    if (status !== Status.Ok) {
      throw new EventBusError(call, status as number);
    }
  }
}
