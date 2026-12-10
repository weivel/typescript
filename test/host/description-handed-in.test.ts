import { afterEach, describe, expect, it } from "vitest";
import { encodeEventDeclarations, Status } from "../../src/core/index.ts";
import { bindDefinition, DescribedCallError, none, type BoundDefinition, type DescribedHandle } from "../../src/host/index.ts";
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

/** The `weivel.events` the bus makes for `publisher`, bound through the standard's own description of it. */
function eventsOf(bus: unknown, publisher: string, topics: { publishes?: string[]; subscribes?: string[] }): BoundDefinition {
  const opened: unknown[] = [null];
  expect(functions.weivel_standard_event_bus_open(bus, publisher, encodeEventDeclarations(topics), opened)).toBe(Status.Ok);
  const standard = realStandard();
  return bindDefinition(opened[0] as object, functions.weivel_standard_events_description() as object, (description, definition) =>
    standard.checkDescription(description, definition),
  );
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
