import { afterEach, describe, expect, it } from "vitest";
import type { PluginContext } from "../../src/context/index.ts";
import { RunEvents } from "../../src/program/events.ts";
import { StopRequest } from "../../src/program/stop-request.ts";
import { Wake } from "../../src/program/wake.ts";
import { ServiceRefusal, type Events, type HeardEvent } from "../../src/standard/index.ts";
import { realStandard } from "../real-standard.ts";
import { recordingLogger, type RecordingLogger } from "../context/world.ts";
import { alive, createHostWorld, plugin, pluginDirectory, registerDirectory, type HostWorld } from "../host/world.ts";

const eventsId = "weivel.events";
const runs: RunEvents[] = [];

afterEach(() => {
  runs.splice(0).forEach((run) => run.destroy());
});

interface Opened {
  readonly world: HostWorld;
  readonly run: RunEvents;
  readonly wake: Wake;
  readonly log: RecordingLogger;
  readonly handles: Map<string, bigint>;
  context(name: string): PluginContext;
}

/** A host holding `alpha`, which declares `events` when given them, and a bus of `capacity` events per subscription. */
function opened(events: Record<string, string[]> | undefined, capacity = 0): Opened {
  const world = createHostWorld();
  const log = recordingLogger();
  const wake = new Wake();
  const run = new RunEvents(realStandard(), world.host, capacity, log.logger, wake);
  runs.push(run);
  const manifest = { importName: "alpha", services: { consumes: [eventsId] }, ...(events === undefined ? {} : { events }) };
  const handles = registerDirectory(world, pluginDirectory([plugin(manifest)])).registered;
  return { world, run, wake, log, handles, context: (name) => alive(world.host.open(handles.get(name)!)) };
}

function eventsOf(context: PluginContext): Events | undefined {
  return context.services.get(context.service<Events>(eventsId));
}

describe("the run's events", () => {
  it("offer a plugin declaring events its own, typed, and deliver only when the program asks", () => {
    const { run, handles, context } = opened({ publishes: ["alpha.said"], subscribes: ["alpha.said"] });
    run.open(handles.get("alpha")!);
    const events = eventsOf(context("alpha"))!;
    const heard: HeardEvent[] = [];

    events.subscribe("alpha.said", (event) => heard.push(event));
    events.publish("alpha.said", { say: "hi" });
    events.publish("alpha.said");
    expect(heard).toEqual([]);
    run.deliver();

    expect(heard).toEqual([
      { topic: "alpha.said", publisher: "alpha", payload: { say: "hi" }, dropped: 0 },
      { topic: "alpha.said", publisher: "alpha", payload: undefined, dropped: 0 },
    ]);
  });

  it("offer a plugin declaring no event none", () => {
    const { run, handles, context } = opened(undefined);

    expect(run.open(handles.get("alpha")!)).toBeUndefined();
    expect(eventsOf(context("alpha"))).toBeUndefined();
  });

  it("refuse a topic the plugin did not declare as a ServiceRefusal naming it", () => {
    const { run, handles, context } = opened({ publishes: ["alpha.said"] });
    run.open(handles.get("alpha")!);
    const events = eventsOf(context("alpha"))!;

    expect(() => events.publish("alpha.other")).toThrow(ServiceRefusal);
    expect(() => events.subscribe("alpha.said", () => {})).toThrow(/alpha\.said/);
  });

  it("hear nothing more once closed, and refuse every call once forgotten, releasing what the plugin still held", () => {
    const { run, handles, context } = opened({ publishes: ["alpha.said"], subscribes: ["alpha.said"] });
    const offered = run.open(handles.get("alpha")!)!;
    const events = eventsOf(context("alpha"))!;
    const heard: unknown[] = [];
    const subscription = events.subscribe("alpha.said", (event) => heard.push(event.payload));
    events.publish("alpha.said", 1);

    offered.close();
    run.deliver();
    expect(heard).toEqual([]);
    expect(() => events.publish("alpha.said", 2)).toThrow(ServiceRefusal);
    offered.forget();

    expect(() => events.publish("alpha.said", 3)).toThrow(/forgotten/);
    expect(() => subscription.release()).not.toThrow();
  });

  it("log a listener that throws, and go on hearing", () => {
    const { run, log, handles, context } = opened({ publishes: ["alpha.said"], subscribes: ["alpha.said"] });
    run.open(handles.get("alpha")!);
    const events = eventsOf(context("alpha"))!;
    const heard: unknown[] = [];
    events.subscribe("alpha.said", (event) => {
      heard.push(event.payload);
      throw new Error("the listener gives up");
    });

    events.publish("alpha.said", 1);
    events.publish("alpha.said", 2);
    run.deliver();

    expect(heard).toEqual([1, 2]);
    expect(log.entries.filter((entry) => entry.level === "error").map((entry) => entry.message)).toEqual([
      "A listener of alpha.said threw: the listener gives up",
      "A listener of alpha.said threw: the listener gives up",
    ]);
  });

  it("wake a waiting run once a publish fills an empty queue, and once a delivery leaves events queued", async () => {
    const { run, wake, handles, context } = opened({ publishes: ["alpha.ping", "alpha.pong"], subscribes: ["alpha.ping"] });
    run.open(handles.get("alpha")!);
    const events = eventsOf(context("alpha"))!;
    events.subscribe("alpha.ping", () => events.publish("alpha.ping"));
    const waiting = new StopRequest().until(undefined, wake);

    events.publish("alpha.ping");

    expect(await waiting).toBe("woken");
    run.deliver();
    expect(await new StopRequest().until(undefined, wake)).toBe("woken");
  });

  it("let a tick that is due go before a wake, which waits for the next wait", async () => {
    const { run, wake, handles, context } = opened({ publishes: ["alpha.said"], subscribes: ["alpha.said"] });
    run.open(handles.get("alpha")!);
    const events = eventsOf(context("alpha"))!;
    events.subscribe("alpha.said", () => {});
    events.publish("alpha.said");

    expect(await new StopRequest().until(Date.now() - 1, wake)).toBe("due");
    expect(await new StopRequest().until(undefined, wake)).toBe("woken");
  });

  it("refuse a queue capacity above the standard's limit", () => {
    const world = createHostWorld();

    expect(() => new RunEvents(realStandard(), world.host, 65_537, recordingLogger().logger, new Wake())).toThrow(/weivel_standard_event_bus_create/);
  });
});
