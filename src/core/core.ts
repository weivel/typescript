import { existsSync } from "node:fs";
import { join } from "node:path";
import koffi from "koffi";
import {
  readActivationPlan,
  readCapabilityList,
  readLedgerRow,
  readLedgerSnapshot,
  readServiceList,
  readSupport,
  type ActivationPlan,
  type CapabilityImplementation,
  type LedgerRow,
  type LedgerSnapshot,
  type Support,
} from "./answers.js";
import { Status, type EdgeSource, type HandleCondition } from "./constants.js";
import { bindCoreFunctions, coreStructs, type CoreFunctionName, type CoreFunctions, type CoreStructName } from "./declarations.js";
import { DeferredStep } from "./deferred-step.js";
import { copyEvent, copyIncompleteEvent, type CoreEvent, type DeadlineEvent } from "./events.js";
import { sharedLibraryFileName } from "./library-file.js";
import { allocateSized, toBigInt } from "./memory.js";
import { textForC } from "./text.js";
import {
  encodeCapacity,
  encodeCoreOptions,
  encodeManifest,
  encodeOffers,
  encodePluginOptions,
  encodeQuarantineReason,
  encodeStrings,
  encodeWantOptions,
  type CapacityAnswer,
  type CoreOptions,
  type Manifest,
  type Offers,
  type QuarantineReason,
  type WantOptions,
} from "./values.js";

/** What one bound call answered: its status, the events drained after it, and its value when it has one. */
export interface CallResult<Value> {
  readonly status: Status;
  readonly events: readonly CoreEvent[];
  readonly value: Value | undefined;
}

/** Receives every drained event, in the order the core queued them, never re-entered. */
export type EventDispatcher = (event: CoreEvent) => void;

/** Called once the events of a call, and of every call made while dispatching them, have all been dispatched. */
export type DrainListener = () => void;

/**
 * Told of each WEIVEL_EVENT_DEADLINE as the wrapper drains it, before any event is dispatched: the deadline to arm,
 * or undefined to disarm.
 *
 * @implNote Read at drain time and not at dispatch, because a dispatch can run after a newer announcement was drained.
 */
export type DeadlineReader = (deadline: number | undefined) => void;

/** The caller's monotonic time in whole milliseconds, read by the wrapper before each call. */
export type ClockReading = () => number;

/**
 * Receives what a dispatcher, a drain listener or a timer-driven call threw, with the event being dispatched when
 * there was one.
 *
 * @remarks No such error ever reaches the caller of a bound call: a caller handed an exception instead of the
 * plugin or registration it asked for could never release it, and a drain driven by a timer would kill the process.
 */
export type ListenerErrorSink = (error: unknown, event: CoreEvent | undefined) => void;

export const defaultListenerErrorSink: ListenerErrorSink = (error, event) => {
  console.error(`weivel: a listener threw${event === undefined ? "" : ` on a ${event.kind} event`}`, error);
};

export interface CoreLibrary {
  readonly path: string;
  readonly functions: CoreFunctions;
}

/** The core library the package's own build leaves in `native/` beside it. */
export function defaultCoreLibraryPath(): string {
  return join(import.meta.dirname, "..", "..", "native", sharedLibraryFileName("weivel_core"));
}

const loadedLibraries = new Map<string, CoreLibrary>();

/** Loads and binds the core library at `path`, once per path. */
export function loadCoreLibrary(path: string = defaultCoreLibraryPath()): CoreLibrary {
  const loaded = loadedLibraries.get(path);
  if (loaded !== undefined) {
    return loaded;
  }
  if (!existsSync(path)) {
    throw new Error(
      `The weivel core library is not at ${path}. Build it with \`node scripts/native.ts\`, or pass the path of a built one.`,
    );
  }
  const library: CoreLibrary = { path, functions: bindCoreFunctions(koffi.load(path)) };
  loadedLibraries.set(path, library);
  return library;
}

export interface CreateCoreOptions {
  readonly library?: CoreLibrary;
  readonly libraryPath?: string;
  readonly options?: CoreOptions;
  readonly dispatcher?: EventDispatcher;
  readonly onListenerError?: ListenerErrorSink;
}

/**
 * Creates a core and drains what its creation queued as any call's events, so only the dispatcher given here hears
 * them. A status other than OK answers no core, and no core exists to queue a refusal for it.
 */
export function createCore(createOptions: CreateCoreOptions = {}): CallResult<Core> {
  const library = createOptions.library ?? loadCoreLibrary(createOptions.libraryPath);
  const created: unknown[] = [null];
  const waiting = new Uint32Array(1);
  const options = createOptions.options === undefined ? null : encodeCoreOptions(createOptions.options);
  const status = library.functions.weivel_core_create(options, created, waiting) as Status;
  if (status !== Status.Ok) {
    return { status, events: [], value: undefined };
  }
  const core = new Core(library.functions, created[0] as object, createOptions.onListenerError, createOptions.dispatcher);
  return { status, events: core.drainCreation(waiting[0]!), value: core };
}

type Release = (answer: object) => number;

/** Reads an answer and releases it, released whatever the read does. */
export function readThenRelease<Value>(answer: object, read: (answer: object) => Value, release: Release): Value {
  try {
    return read(answer);
  } finally {
    release(answer);
  }
}

type EventCopier = (event: object) => CoreEvent | undefined;

/**
 * Moves every queued event into `drained`: the only caller of weivel_next_event. `pending` holds how many events the
 * core said wait and receives each later count, so a queue the core reported empty costs no crossing; without it the
 * drain runs until the core answers NONE. Each event is released whatever copying it does, so the next
 * weivel_next_event never meets an unreleased event. An event `copy` cannot copy is drained as `copyIncomplete`
 * copies it and `report` is told once; one neither can copy goes to `report` alone, and the rest are still drained.
 * A status other than OK or NONE is a defect of the layer, since the layer built the event struct, and ends the drain.
 */
export function drainEvents(
  functions: CoreFunctions,
  core: object,
  eventBuffer: object,
  drained: CoreEvent[],
  copy: EventCopier,
  copyIncomplete: EventCopier,
  report: ListenerErrorSink,
  pending: Uint32Array | null = null,
): void {
  let waiting = pending === null ? Number.POSITIVE_INFINITY : pending[0]!;
  while (waiting > 0) {
    const status = functions.weivel_next_event(core, eventBuffer, pending) as Status;
    if (status === Status.None) {
      return;
    }
    if (status !== Status.Ok) {
      report(new Error(`weivel_next_event answered status ${status}: the core refused the layer's event struct, so the rest of its queue waits.`), undefined);
      return;
    }
    waiting = pending === null ? waiting : pending[0]!;
    try {
      const event = copyOrMarkIncomplete(eventBuffer, copy, copyIncomplete, report);
      if (event !== undefined) {
        drained.push(event);
      }
    } finally {
      functions.weivel_event_release(eventBuffer);
    }
  }
}

function copyOrMarkIncomplete(
  eventBuffer: object,
  copy: EventCopier,
  copyIncomplete: EventCopier,
  report: ListenerErrorSink,
): CoreEvent | undefined {
  try {
    return copy(eventBuffer);
  } catch (error) {
    return copyFixedPart(eventBuffer, error, copyIncomplete, report);
  }
}

function copyFixedPart(eventBuffer: object, error: unknown, copyIncomplete: EventCopier, report: ListenerErrorSink): CoreEvent | undefined {
  let event: CoreEvent | undefined;
  try {
    event = copyIncomplete(eventBuffer);
  } catch {
    event = undefined;
  }
  report(error, event);
  return event;
}

/**
 * The calls that hand the core something their caller made: a manifest, an edge source, options, a reason, an id or
 * an answer. The core calling one of them malformed is the caller's mistake, answered with the core's refusal; any
 * other call the layer built whole, so its being malformed is a defect of the layer.
 */
const callsCarryingTheCallersValues: ReadonlySet<CoreFunctionName> = new Set<CoreFunctionName>([
  "weivel_advance",
  "weivel_supports",
  "weivel_register_manifest",
  "weivel_plan_activation",
  "weivel_quarantine_plugin",
  "weivel_register_service",
  "weivel_get_service",
  "weivel_want_service",
  "weivel_report_capacity",
  "weivel_watch_service",
  "weivel_provide_capability",
  "weivel_all_capabilities",
  "weivel_watch_capability",
]);

function allocateZeroed(name: CoreStructName): object {
  return allocateSized(coreStructs[name]);
}

/**
 * The wrapper's own hooks, which this package's modules reach and its exports never hand anyone, so nothing but the
 * layer drains the core or moves its timer.
 */
export interface WrapperHooks {
  setDispatcher(dispatcher: EventDispatcher | undefined): void;
  /**
   * Sets the clock the wrapper reads before each call, so a deadline that has fallen due is handed to the core before
   * the call is made; undefined, the wrapper makes no such check.
   *
   * @implNote The timer firing is not enough on its own: the clock can pass the deadline before the language's
   * scheduler takes its turn, and a registration made then would serve a want the core should already have timed out.
   */
  setClock(clock: ClockReading | undefined): void;
  /** Sets the one reader told of every deadline announcement at drain time; undefined removes it. */
  setDeadlineReader(reader: DeadlineReader | undefined): void;
  /**
   * Runs `step`, holding back the dispatch of every event drained meanwhile until it returns, so what `step` records
   * of a call's answer is in place before any event that call queued is dispatched. Inside a dispatch they wait
   * behind it already.
   */
  holdDispatch<Value>(step: () => Value): Value;
}

let hooksOf: (core: Core) => WrapperHooks;

/** The hooks of `core`'s wrapper; exported from this file only, never from the core module. */
export function wrapperHooks(core: Core): WrapperHooks {
  return hooksOf(core);
}

/**
 * One core, every call to which goes through one function that makes the call and then drains the event queue.
 *
 * @remarks Events are copied and released as they are drained, then dispatched first in, first out once the whole
 * queue is empty. A call the dispatcher makes drains its own events onto the end of what is already drained, so they
 * are dispatched after every event drained before them. The dispatcher is therefore never re-entered and sees every
 * event in the core's order.
 */
export class Core {
  static {
    hooksOf = (core) => ({
      setDispatcher: (dispatcher) => void (core.#dispatcher = dispatcher),
      setClock: (clock) => void (core.#clock = clock),
      setDeadlineReader: (reader) => void (core.#deadlineReader = reader),
      holdDispatch: (step) => core.#holdDispatch(step),
    });
  }

  readonly #functions: CoreFunctions;
  readonly #event: object;
  #core: object | null;
  #dispatcher: EventDispatcher | undefined;
  readonly #drainListeners = new Set<DrainListener>();
  #deadlineReader: DeadlineReader | undefined;
  #clock: ClockReading | undefined;
  #announcedDeadline: number | undefined;
  readonly #pending = new Uint32Array(1);
  readonly #undispatched: (CoreEvent | DeferredStep)[] = [];
  #settling = false;
  #drainedCount = 0;
  readonly #sequences = new WeakMap<CoreEvent, number>();
  readonly #onListenerError: ListenerErrorSink;

  constructor(
    functions: CoreFunctions,
    core: object,
    onListenerError: ListenerErrorSink = defaultListenerErrorSink,
    dispatcher?: EventDispatcher,
  ) {
    this.#functions = functions;
    this.#core = core;
    this.#onListenerError = onListenerError;
    this.#dispatcher = dispatcher;
    this.#event = allocateZeroed("weivel_event");
  }

  /** Drains and dispatches the `waiting` events the core's creation queued, as a call's are; answers them. */
  drainCreation(waiting: number): CoreEvent[] {
    const events: CoreEvent[] = [];
    this.#pending[0] = waiting;
    this.#drainAndSettle(this.#liveCore(), events, this.#pending);
    return events;
  }

  /** Hands an error to the core's listener error sink; a sink that throws is reported to the console instead. */
  reportListenerError(error: unknown, event?: CoreEvent): void {
    try {
      this.#onListenerError(error, event);
    } catch (sinkError) {
      defaultListenerErrorSink(sinkError, event);
    }
  }

  /** How many events this core's wrapper has drained so far; each event's sequence is its place in that count. */
  get drainedCount(): number {
    return this.#drainedCount;
  }

  /** The place of a drained event in the order this core's events were drained, counted from 1. */
  sequenceOf(event: CoreEvent): number | undefined {
    return this.#sequences.get(event);
  }

  #holdDispatch<Value>(step: () => Value): Value {
    if (this.#settling) {
      return step();
    }
    this.#settling = true;
    try {
      return step();
    } finally {
      this.#settling = false;
      this.#settle();
    }
  }

  /** Adds a listener told after every drain; the answer removes it. */
  addDrainListener(listener: DrainListener): () => void {
    this.#drainListeners.add(listener);
    return () => this.#drainListeners.delete(listener);
  }

  /**
   * Runs `step` once every event drained so far has been dispatched: at once outside a dispatch, and inside one as a
   * step queued behind the events already waiting, since the dispatcher is never re-entered. What it throws goes to
   * the listener error sink.
   */
  whenDispatched(step: () => void): void {
    const deferred = new DeferredStep(step);
    if (this.#settling) {
      this.#undispatched.push(deferred);
    } else {
      this.#runStep(deferred);
    }
  }

  get destroyed(): boolean {
    return this.#core === null;
  }

  destroy(): void {
    if (this.#core === null) {
      return;
    }
    this.#functions.weivel_core_destroy(this.#core);
    this.#core = null;
    koffi.free(this.#event);
  }

  nextDeadline(): CallResult<number> {
    const deadline: unknown[] = [0];
    return this.#invoke(
      "weivel_next_deadline",
      (core, pending) => this.#functions.weivel_next_deadline(core, deadline, pending),
      () => Number(deadline[0]),
    );
  }

  advance(now: number): CallResult<undefined> {
    return this.#callAndDrain(this.#liveCore(), (core, pending) => this.#functions.weivel_advance(core, now, pending));
  }

  /** Whether a plugin of `manifest` can be given what it was built with, compared with `offers`, or with nothing without them. */
  supports(manifest: Manifest, offers?: Offers): CallResult<Support> {
    const encoded = encodeManifest(manifest);
    const offered = offers === undefined ? null : encodeOffers(offers);
    return this.#invokeWithAnswer(
      "weivel_supports",
      "weivel_support",
      (core, answer, pending) => this.#functions.weivel_supports(core, encoded, offered, answer, pending),
      readSupport,
      (answer) => this.#functions.weivel_support_release(answer),
    );
  }

  registerManifest(manifest: Manifest): CallResult<bigint> {
    const encoded = encodeManifest(manifest);
    return this.#invokeForHandle("weivel_register_manifest", (core, handle, pending) =>
      this.#functions.weivel_register_manifest(core, encoded, handle, pending),
    );
  }

  planActivation(plugins: readonly bigint[], edgeSource: EdgeSource, hostProvided?: readonly string[]): CallResult<ActivationPlan> {
    const pluginList = plugins.length === 0 ? null : [...plugins];
    const provided = hostProvided === undefined ? null : encodeStrings(hostProvided);
    return this.#invokeWithAnswer(
      "weivel_plan_activation",
      "weivel_activation_plan",
      (core, answer, pending) =>
        this.#functions.weivel_plan_activation(core, pluginList, plugins.length, edgeSource, provided, answer, pending),
      readActivationPlan,
      (answer) => this.#functions.weivel_activation_plan_release(answer),
    );
  }

  openPlugin(plugin: bigint, payload?: bigint): CallResult<undefined> {
    const options = payload === undefined ? null : encodePluginOptions(payload);
    return this.#invoke("weivel_open_plugin", (core, pending) => this.#functions.weivel_open_plugin(core, plugin, options, pending));
  }

  pluginPayload(plugin: bigint): CallResult<bigint> {
    return this.#invokeForHandle("weivel_plugin_payload", (core, payload, pending) => this.#functions.weivel_plugin_payload(core, plugin, payload, pending));
  }

  releasePlugin(plugin: bigint): CallResult<undefined> {
    return this.#invoke("weivel_release_plugin", (core, pending) => this.#functions.weivel_release_plugin(core, plugin, pending));
  }

  quarantinePlugin(plugin: bigint, reason?: QuarantineReason): CallResult<undefined> {
    const encoded = reason === undefined ? null : encodeQuarantineReason(reason);
    return this.#invoke("weivel_quarantine_plugin", (core, pending) => this.#functions.weivel_quarantine_plugin(core, plugin, encoded, pending));
  }

  forgetPlugin(plugin: bigint): CallResult<undefined> {
    return this.#invoke("weivel_forget_plugin", (core, pending) => this.#functions.weivel_forget_plugin(core, plugin, pending));
  }

  registerService(owner: bigint, id: string): CallResult<bigint> {
    textForC(id);
    return this.#invokeForHandle("weivel_register_service", (core, handle, pending) => this.#functions.weivel_register_service(core, owner, id, handle, pending));
  }

  registerServiceAwaitingReleases(owner: bigint, id: string): CallResult<bigint> {
    textForC(id);
    return this.#invokeForHandle("weivel_register_service_awaiting_releases", (core, handle, pending) =>
      this.#functions.weivel_register_service_awaiting_releases(core, owner, id, handle, pending),
    );
  }

  releaseHolding(holder: bigint, registration: bigint): CallResult<undefined> {
    return this.#invoke("weivel_release_holding", (core, pending) => this.#functions.weivel_release_holding(core, holder, registration, pending));
  }

  unregister(handle: bigint): CallResult<undefined> {
    return this.#invoke("weivel_unregister", (core, pending) => this.#functions.weivel_unregister(core, handle, pending));
  }

  handleState(handle: bigint): CallResult<HandleCondition> {
    const condition: unknown[] = [0];
    return this.#invoke(
      "weivel_handle_state",
      (core, pending) => this.#functions.weivel_handle_state(core, handle, condition, pending),
      () => condition[0] as HandleCondition,
    );
  }

  getService(plugin: bigint, id: string): CallResult<bigint> {
    textForC(id);
    return this.#invokeForHandle("weivel_get_service", (core, handle, pending) => this.#functions.weivel_get_service(core, plugin, id, handle, pending));
  }

  wantService(plugin: bigint, id: string, options?: WantOptions): CallResult<bigint> {
    textForC(id);
    const encoded = options === undefined ? null : encodeWantOptions(options);
    return this.#invokeForHandle("weivel_want_service", (core, handle, pending) =>
      this.#functions.weivel_want_service(core, plugin, id, encoded, handle, pending),
    );
  }

  reportCapacity(want: bigint, registration: bigint, answer: CapacityAnswer, now: number): CallResult<undefined> {
    const encoded = encodeCapacity(answer);
    return this.#invoke("weivel_report_capacity", (core, pending) => this.#functions.weivel_report_capacity(core, want, registration, encoded, now, pending));
  }

  watchService(plugin: bigint, id: string): CallResult<bigint> {
    textForC(id);
    return this.#invokeForHandle("weivel_watch_service", (core, handle, pending) => this.#functions.weivel_watch_service(core, plugin, id, handle, pending));
  }

  serviceIds(plugin: bigint): CallResult<string[]> {
    return this.#invokeForServiceList("weivel_service_ids", (core, answer, pending) => this.#functions.weivel_service_ids(core, plugin, answer, pending));
  }

  unboundServices(plugin: bigint): CallResult<string[]> {
    return this.#invokeForServiceList("weivel_unbound_services", (core, answer, pending) =>
      this.#functions.weivel_unbound_services(core, plugin, answer, pending),
    );
  }

  provideCapability(plugin: bigint, id: string): CallResult<bigint> {
    textForC(id);
    return this.#invokeForHandle("weivel_provide_capability", (core, handle, pending) =>
      this.#functions.weivel_provide_capability(core, plugin, id, handle, pending),
    );
  }

  verifyActivation(plugin: bigint): CallResult<undefined> {
    return this.#invoke("weivel_verify_activation", (core, pending) => this.#functions.weivel_verify_activation(core, plugin, pending));
  }

  allCapabilities(plugin: bigint, id: string): CallResult<CapabilityImplementation[]> {
    textForC(id);
    return this.#invokeWithAnswer(
      "weivel_all_capabilities",
      "weivel_capability_list",
      (core, answer, pending) => this.#functions.weivel_all_capabilities(core, plugin, id, answer, pending),
      readCapabilityList,
      (answer) => this.#functions.weivel_capability_list_release(answer),
    );
  }

  watchCapability(plugin: bigint, id: string): CallResult<bigint> {
    textForC(id);
    return this.#invokeForHandle("weivel_watch_capability", (core, handle, pending) =>
      this.#functions.weivel_watch_capability(core, plugin, id, handle, pending),
    );
  }

  ledger(): CallResult<LedgerSnapshot> {
    return this.#invokeWithAnswer(
      "weivel_ledger",
      "weivel_ledger_snapshot",
      (core, answer, pending) => this.#functions.weivel_ledger(core, answer, pending),
      readLedgerSnapshot,
      (answer) => this.#functions.weivel_ledger_snapshot_release(answer),
    );
  }

  ledgerEntry(plugin: bigint): CallResult<LedgerRow> {
    return this.#invokeWithAnswer(
      "weivel_ledger_entry",
      "weivel_ledger_row",
      (core, answer, pending) => this.#functions.weivel_ledger_entry(core, plugin, answer, pending),
      readLedgerRow,
      (answer) => this.#functions.weivel_ledger_row_release(answer),
    );
  }

  #invokeForHandle(name: CoreFunctionName, call: (core: object, handle: unknown[], pending: Uint32Array) => number): CallResult<bigint> {
    const handle: unknown[] = [0];
    return this.#invoke(
      name,
      (core, pending) => call(core, handle, pending),
      () => toBigInt(handle[0]),
    );
  }

  #invokeForServiceList(name: CoreFunctionName, call: (core: object, answer: object, pending: Uint32Array) => number): CallResult<string[]> {
    return this.#invokeWithAnswer(name, "weivel_service_list", call, readServiceList, (answer) =>
      this.#functions.weivel_service_list_release(answer),
    );
  }

  #invokeWithAnswer<Value>(
    name: CoreFunctionName,
    answerStruct: CoreStructName,
    call: (core: object, answer: object, pending: Uint32Array) => number,
    read: (answer: object) => Value,
    release: Release,
  ): CallResult<Value> {
    const answer = allocateZeroed(answerStruct);
    try {
      return this.#invoke(
        name,
        (core, pending) => call(core, answer, pending),
        () => readThenRelease(answer, read, release),
      );
    } finally {
      koffi.free(answer);
    }
  }

  /**
   * The one function every call taking a core goes through: it first hands the core a deadline that has fallen due,
   * then makes the call, reads the call's value when the status is OK, drains what the core said waits, and
   * dispatches what it drained. The drain runs whatever the call or the read throws, so a call's events always belong
   * to it; a call that threw before the core answered says nothing of the queue, which is then drained until the core
   * answers NONE.
   */
  #invoke<Value>(name: CoreFunctionName, call: (core: object, pending: Uint32Array) => number, readValue?: () => Value): CallResult<Value> {
    this.#advanceToDueDeadline(this.#liveCore());
    const result = this.#callAndDrain(this.#liveCore(), call, readValue);
    if (result.status === Status.Malformed && !callsCarryingTheCallersValues.has(name)) {
      this.#reportMalformedLayerCall(name, result.events);
    }
    return result;
  }

  #reportMalformedLayerCall(name: CoreFunctionName, events: readonly CoreEvent[]): void {
    const refusal = events.find((event) => event.kind === "refusal");
    const detail = refusal?.kind === "refusal" && refusal.refusal.detail !== null ? `: ${refusal.refusal.detail}` : "";
    this.reportListenerError(new Error(`The core called ${name}, a call the layer built whole, malformed${detail}.`), refusal);
  }

  /** Advances the core to the clock when it has reached the announced deadline; the advance itself is not checked. */
  #advanceToDueDeadline(core: object): void {
    const deadline = this.#announcedDeadline;
    if (this.#clock === undefined || deadline === undefined) {
      return;
    }
    const now = this.#clock();
    if (now >= deadline) {
      this.#callAndDrain(core, (live, pending) => this.#functions.weivel_advance(live, now, pending));
    }
  }

  #callAndDrain<Value>(core: object, call: (core: object, pending: Uint32Array) => number, readValue?: () => Value): CallResult<Value> {
    const events: CoreEvent[] = [];
    let answered = false;
    try {
      const status = call(core, this.#pending) as Status;
      answered = true;
      const value = status === Status.Ok ? readValue?.() : undefined;
      return { status, events, value };
    } finally {
      this.#drainAndSettle(core, events, answered ? this.#pending : null);
    }
  }

  #drainAndSettle(core: object, events: CoreEvent[], pending: Uint32Array | null): void {
    try {
      drainEvents(
        this.#functions,
        core,
        this.#event,
        events,
        (event) => this.#copyAndReadDeadline(event),
        copyIncompleteEvent,
        (error, event) => this.reportListenerError(error, event),
        pending,
      );
    } finally {
      this.#number(events);
      this.#undispatched.push(...events);
      this.#settle();
    }
  }

  #number(events: readonly CoreEvent[]): void {
    for (const event of events) {
      this.#drainedCount += 1;
      this.#sequences.set(event, this.#drainedCount);
    }
  }

  #copyAndReadDeadline(eventBuffer: object): CoreEvent | undefined {
    const event = copyEvent(eventBuffer);
    if (event?.kind === "deadline") {
      this.#readDeadline(event);
    }
    return event;
  }

  #readDeadline(event: DeadlineEvent): void {
    this.#announcedDeadline = event.at;
    try {
      this.#deadlineReader?.(event.at);
    } catch (error) {
      this.reportListenerError(error, event);
    }
  }

  #liveCore(): object {
    if (this.#core === null) {
      throw new Error("This weivel core was destroyed; no call can be made on it.");
    }
    return this.#core;
  }

  #settle(): void {
    if (this.#settling) {
      return;
    }
    this.#settling = true;
    try {
      do {
        this.#dispatchUndispatched();
        this.#notifyDrainListeners();
      } while (this.#undispatched.length > 0);
    } finally {
      this.#settling = false;
    }
  }

  #dispatchUndispatched(): void {
    for (let next = this.#undispatched.shift(); next !== undefined; next = this.#undispatched.shift()) {
      if (next instanceof DeferredStep) {
        this.#runStep(next);
      } else {
        this.#dispatchOne(next);
      }
    }
  }

  #dispatchOne(event: CoreEvent): void {
    try {
      this.#dispatcher?.(event);
    } catch (error) {
      this.reportListenerError(error, event);
    }
  }

  #runStep(deferred: DeferredStep): void {
    try {
      deferred.step();
    } catch (error) {
      this.reportListenerError(error);
    }
  }

  #notifyDrainListeners(): void {
    for (const listener of [...this.#drainListeners]) {
      try {
        listener();
      } catch (error) {
        this.reportListenerError(error);
      }
    }
  }
}
