import koffi from "koffi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeEventDeclarations, Status } from "../../src/core/index.ts";
import { bindDefinition, DescribedCallError, none, type BoundDefinition, type DescribedHandle } from "../../src/host/index.ts";
import { bindDescribed } from "../../src/host/description/definition.ts";
import { HandleHoldings } from "../../src/host/description/handles.ts";
import { DescribedKind, DescribedReturn, DescribedRole, descriptionStructs } from "../../src/host/description/layout.ts";
import type { DescribedOperation, DescribedParameter, Description } from "../../src/host/description/reader.ts";
import { loadStandardLibrary, standardSizeOf } from "../../src/standard/index.ts";
import { realStandard, standardLibraryPath } from "../real-standard.ts";

const functions = loadStandardLibrary(standardLibraryPath).functions;
const buses: unknown[] = [];

/** More than koffi's 8192 slots for registered callbacks, so a slot never freed shows as a failed registration. */
const moreThanEveryCallbackSlot = 8300;

afterEach(() => {
  buses.splice(0).forEach((bus) => functions.weivel_standard_event_bus_destroy(bus));
});

interface HeardEvent {
  readonly topic: string;
  readonly publisher: string;
  readonly payload?: unknown;
  readonly dropped: number | bigint;
}

function newBus(): unknown {
  const made: unknown[] = [null];
  const options = { size: standardSizeOf("weivel_standard_event_bus_options"), queue_capacity: 0, wake: null, wake_context: null };
  expect(functions.weivel_standard_event_bus_create(options, made)).toBe(Status.Ok);
  buses.push(made[0]);
  return made[0];
}

/** The standard's description of `weivel.events`, copied with `subscribe` named as borrowing its listener. */
function borrowingEventsDescription(): object {
  const type = descriptionStructs.weivel_standard_description;
  const fields = koffi.decode(functions.weivel_standard_events_description() as object, type) as Record<string, unknown>;
  const borrowing = koffi.alloc("const char *", 1) as object;
  koffi.encode(borrowing, "const char *", "subscribe");
  const copy = koffi.alloc(type, 1) as object;
  koffi.encode(copy, type, { ...fields, borrowing, borrowing_count: 1 });
  return copy;
}

/** The `weivel.events` the bus makes for `publisher`, bound through the standard's own description of it by default. */
function eventsOf(
  bus: unknown,
  publisher: string,
  topics: { publishes?: string[]; subscribes?: string[] },
  description: object = functions.weivel_standard_events_description() as object,
): BoundDefinition {
  const opened: unknown[] = [null];
  expect(functions.weivel_standard_event_bus_open(bus, publisher, encodeEventDeclarations(topics), opened)).toBe(Status.Ok);
  const standard = realStandard();
  return bindDefinition(opened[0] as object, description, (checked) => standard.checkDescription(checked));
}

const pointerSize = koffi.sizeof("void *");
const hearPrototype = koffi.proto("int", ["void *", "uint64_t"]);
const takePrototype = koffi.proto("int", ["void *", "void *"]);

function inputParameter(name: string, kind: number, type: string | null = null): DescribedParameter {
  return { name, kind, role: DescribedRole.Input, element: 0, type, count: null, release: null };
}

function statusOperation(name: string, position: number, input: DescribedParameter): DescribedOperation {
  return { name, offset: position * pointerSize, returns: DescribedReturn.Status, parameters: [inputParameter("context", DescribedKind.Context), input] };
}

function definitionDescription(definition: string, operations: DescribedOperation[], more: Partial<Description> = {}): Description {
  const size = (2 + operations.length) * pointerSize;
  const members = [
    { name: "size", offset: 0, size: 4, kind: DescribedKind.U32, element: 0, type: null, count: null, release: null },
    { name: "context", offset: pointerSize, size: pointerSize, kind: DescribedKind.Context, element: 0, type: null, count: null, release: null },
  ];
  return { definition, revision: 0, types: [{ name: definition, size, firstShape: size, members }], enums: [], operations, blocking: [], borrowing: [], definitions: [], ...more };
}

/** A provider answering no handle: `visit` borrows its listener and calls it at once, `keep` keeps it for `callKept`. */
function takerOf(): { readonly taker: BoundDefinition; readonly holdings: HandleHoldings; callKept(value: number): number } {
  const listener = definitionDescription("listener", [statusOperation("hear", 2, inputParameter("value", DescribedKind.U64))]);
  const handed = inputParameter("listener", DescribedKind.Definition, "listener");
  const description = definitionDescription("taker", [statusOperation("visit", 2, handed), statusOperation("keep", 3, handed)], { borrowing: ["visit"], definitions: [listener] });
  const hearOf = (given: object): object => koffi.decode(given, 2 * pointerSize, "void *") as object;
  let kept: object | undefined;
  const visit = koffi.register((_context: unknown, given: object) => koffi.call(hearOf(given), hearPrototype, null, 5) as number, koffi.pointer(takePrototype));
  const keep = koffi.register((_context: unknown, given: object) => ((kept = hearOf(given)), Status.Ok), koffi.pointer(takePrototype));
  const block = koffi.alloc("uint8_t", 4 * pointerSize) as object;
  koffi.encode(block, 0, "uint32_t", 4 * pointerSize);
  koffi.encode(block, pointerSize, "void *", null);
  koffi.encode(block, 2 * pointerSize, "void *", visit);
  koffi.encode(block, 3 * pointerSize, "void *", keep);
  const holdings = new HandleHoldings();
  const taker = bindDescribed({ definition: { library: "taker", pointer: block }, description, holdings, isOpen: () => true });
  return { taker, holdings, callKept: (value) => koffi.call(kept!, hearPrototype, null, value) as number };
}

function deliver(bus: unknown): void {
  expect(functions.weivel_standard_event_bus_deliver(bus)).toBe(Status.Ok);
}

describe("a definition handed in as an input", () => {
  it("is built from the caller's functions, so the provider calls back into them with its inputs read through the description", async () => {
    const bus = newBus();
    const events = eventsOf(bus, "alpha", { publishes: ["alpha.said"], subscribes: ["alpha.said"] });
    const heard: HeardEvent[] = [];

    await events.subscribe!({ topic: "alpha.said", listener: { hear: ({ event }: { event: HeardEvent }) => void heard.push(event) } });
    await events.publish!({ topic: "alpha.said", payload: { say: "hi", list: [1, true, null] } });
    await events.publish!({ topic: "alpha.said", payload: none });
    deliver(bus);

    expect(heard).toEqual([
      { topic: "alpha.said", publisher: "alpha", payload: { say: "hi", list: [1, true, null] }, dropped: 0 },
      { topic: "alpha.said", publisher: "alpha", dropped: 0 },
    ]);
  });

  it("answers the status its function returns, OK when it returns nothing, and lets one that throws be answered too", async () => {
    const bus = newBus();
    const events = eventsOf(bus, "alpha", { publishes: ["alpha.said"], subscribes: ["alpha.said"] });
    const heard: string[] = [];

    await events.subscribe!({
      topic: "alpha.said",
      listener: {
        hear: () => {
          heard.push("throwing");
          throw new Error("the listener gives up");
        },
      },
    });
    await events.subscribe!({ topic: "alpha.said", listener: { hear: () => (heard.push("refusing"), Status.Refused) } });
    await events.publish!({ topic: "alpha.said", payload: 1 });
    await events.publish!({ topic: "alpha.said", payload: 2 });
    deliver(bus);

    expect(heard).toEqual(["throwing", "throwing", "refusing", "refusing"]);
  });

  it("answers the status of a DescribedCallError it throws, and REFUSED for any other error or one that says OK", async () => {
    const { taker, callKept } = takerOf();
    const thrown = [
      new DescribedCallError("work", Status.OutcomeUnknown, "the wire closed", null),
      new DescribedCallError("work", Status.OutOfMemory, null, null),
      new DescribedCallError("work", Status.Ok, null, null),
      new Error("the listener gives up"),
    ];

    await taker.keep!({
      listener: {
        hear: ({ value }: { value: number }) => {
          throw thrown[value]!;
        },
      },
    });

    expect(thrown.map((_error, index) => callKept(index))).toEqual([Status.OutcomeUnknown, Status.OutOfMemory, Status.Refused, Status.Refused]);
  });

  it("is never called again once the handle its call answered is released, from inside its own call too", async () => {
    const bus = newBus();
    const events = eventsOf(bus, "alpha", { publishes: ["alpha.said"], subscribes: ["alpha.said"] });
    const heard: unknown[] = [];
    let subscription: DescribedHandle | undefined;

    subscription = (await events.subscribe!({
      topic: "alpha.said",
      listener: {
        hear: ({ event }: { event: HeardEvent }) => {
          heard.push(event.payload);
          subscription?.release();
        },
      },
    })) as DescribedHandle;
    await events.publish!({ topic: "alpha.said", payload: 1 });
    await events.publish!({ topic: "alpha.said", payload: 2 });
    deliver(bus);
    await events.publish!({ topic: "alpha.said", payload: 3 });
    deliver(bus);

    expect(heard).toEqual([1]);
  });

  it("frees what it registered once its handle is released, so subscribing again and again never runs out", async () => {
    const bus = newBus();
    const events = eventsOf(bus, "alpha", { subscribes: ["alpha.said"] });

    for (let round = 0; round < moreThanEveryCallbackSlot; round += 1) {
      const subscription = (await events.subscribe!({ topic: "alpha.said", listener: { hear: () => Status.Ok } })) as DescribedHandle;
      subscription.release();
    }
  });

  it("frees what it registered at once when the call refuses it", async () => {
    const bus = newBus();
    const events = eventsOf(bus, "alpha", { subscribes: ["alpha.said"] });

    for (let round = 0; round < moreThanEveryCallbackSlot; round += 1) {
      await expect(events.subscribe!({ topic: "beta.said", listener: { hear: () => Status.Ok } })).rejects.toBeInstanceOf(DescribedCallError);
    }
    const subscription = (await events.subscribe!({ topic: "alpha.said", listener: { hear: () => Status.Ok } })) as DescribedHandle;
    subscription.release();
  });

  it("is let go at each answer of an operation that borrows it, whatever that answered", async () => {
    const registrations = vi.spyOn(koffi, "register");
    const unregistrations = vi.spyOn(koffi, "unregister");
    const events = eventsOf(newBus(), "alpha", { subscribes: ["alpha.said"] }, borrowingEventsDescription());

    await events.subscribe!({ topic: "alpha.said", listener: { hear: () => Status.Ok } });

    expect(registrations).toHaveBeenCalledTimes(1);
    expect(unregistrations).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it("is called during the call that borrows it, again and again without running out", async () => {
    const { taker } = takerOf();
    let heard = 0;
    for (let round = 0; round < moreThanEveryCallbackSlot; round += 1) {
      await taker.visit!({ listener: { hear: ({ value }: { value: number }) => void (heard += value) } });
    }
    expect(heard).toBe(5 * moreThanEveryCallbackSlot);
  });

  it("stays callable after a call that neither borrows it nor answers a handle, until what it was handed to is released", async () => {
    const { taker, holdings, callKept } = takerOf();
    const unregistrations = vi.spyOn(koffi, "unregister");
    const heard: unknown[] = [];

    await taker.keep!({ listener: { hear: ({ value }: { value: unknown }) => void heard.push(value) } });
    expect(callKept(9)).toBe(Status.Ok);
    expect(heard).toEqual([9]);
    expect(unregistrations).not.toHaveBeenCalled();

    holdings.releaseAll();
    expect(unregistrations).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it("is refused before anything is called when it names an operation the description lacks or offers one that is no function", async () => {
    const bus = newBus();
    const events = eventsOf(bus, "alpha", { subscribes: ["alpha.said"] });

    await expect(events.subscribe!({ topic: "alpha.said", listener: { hear: () => 0, listen: () => 0 } })).rejects.toThrow(TypeError);
    await expect(events.subscribe!({ topic: "alpha.said", listener: { hear: "loudly" } })).rejects.toThrow(TypeError);
    await expect(events.subscribe!({ topic: "alpha.said", listener: "a listener" })).rejects.toThrow(TypeError);
  });

  it("leaves an operation it does not offer NULL, so the provider sees none", async () => {
    const bus = newBus();
    const events = eventsOf(bus, "alpha", { subscribes: ["alpha.said"] });

    await expect(events.subscribe!({ topic: "alpha.said", listener: {} })).rejects.toMatchObject({ status: Status.Malformed });
  });
});
