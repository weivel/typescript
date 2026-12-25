import koffi from "koffi";
import { describe, expect, it } from "vitest";
import { HOST, Status } from "../../src/core/index.ts";
import type { PluginContext, PluginEvent, RevokedPluginEvent } from "../../src/context/index.ts";
import { boundDefinitionOf, LibraryUnloadedError, type BoundDefinition } from "../../src/host/index.ts";
import { hostInternals } from "../../src/host/host.ts";
import type { LibraryDeclaration, LibraryFunction } from "../../src/standard/index.ts";
import { realStandard } from "../real-standard.ts";
import { alive, createHostWorld, echoLibraryPath, type HostWorld } from "./world.ts";

const echoDefinition = koffi.struct({ size: "uint32_t", context: "void *", echo: "void *", release: "void *", count_unloads: "void *" });
const countUnloadsOperation = koffi.proto("void", ["void *", "void *"]);
/** Counters a binary writes when it closes, which may be at process exit, so none is ever freed. */
const counters: object[] = [];

const bytesFunction: LibraryFunction = { name: "echo", symbol: "echo_echo", context: 0 };
const echoDefinitionService = { id: "echo", revision: 1, functions: [] };

function declaration(services: LibraryDeclaration["services"], release: string | null = null, describedBy = "echo_contracts"): LibraryDeclaration {
  return { importName: "echo", version: "0.2.0", release, services, describedBy };
}

const definitionOnly = declaration([echoDefinitionService]);
const bothKinds = declaration([{ id: "echo-bytes", revision: 1, functions: [bytesFunction] }, echoDefinitionService], "echo_release");

/** A host that reads a library's text through the standard. */
function readingWorld(options: Parameters<typeof createHostWorld>[1] = {}): HostWorld {
  return createHostWorld({}, { contractsReader: realStandard(), ...options });
}

/** A plugin opened on the host, consuming `ids`, with every event the host hands it recorded. */
function holder(world: HostWorld, name: string, ids: readonly string[], provides: readonly string[] = []): { context: PluginContext; events: PluginEvent[] } {
  const services = { consumes: ids.map((id) => ({ id })), provides: provides.map((id) => ({ id })) };
  const entry = provides.length > 0 ? { entry: `${name}.ts` } : {};
  const registered = alive(world.host.register({ importName: name, services, ...entry }, { activate() {} }));
  const context = alive(world.host.open(registered.plugin!));
  const events: PluginEvent[] = [];
  context.events.listen((event) => void events.push(event));
  return { context, events };
}

/** Hands the binary a counter it adds one to when it is closed, through `definition`, and answers how to read it. */
function countUnloads(definition: unknown): () => number {
  const operations = koffi.decode(boundDefinitionOf(definition)!.pointer, echoDefinition) as Record<string, unknown>;
  const counter = koffi.alloc("uint64_t", 1) as object;
  koffi.encode(counter, "uint64_t", 0);
  counters.push(counter);
  koffi.call(operations.count_unloads, countUnloadsOperation, operations.context, counter);
  return () => Number(koffi.decode(counter, "uint64_t") as bigint | number);
}

function revocationOf(events: readonly PluginEvent[], id: string): RevokedPluginEvent {
  const revoked = events.find((event): event is RevokedPluginEvent => event.kind === "revoked" && event.id === id);
  if (revoked === undefined) {
    throw new Error(`no revocation of ${id} reached the plugin`);
  }
  return revoked;
}

function hostReaches(world: HostWorld, id: string): boolean {
  return hostInternals(world.host).core.getService(HOST, id).status === Status.Ok;
}

describe("a definition service", () => {
  it("stands for the struct's own address, carrying the library it came from", () => {
    const world = readingWorld();
    const library = alive(world.host.loadLibrary(definitionOnly, echoLibraryPath));
    const definition = library.described.get("echo")!;
    const { context } = holder(world, "agenda", ["echo"]);

    expect(context.services.get(context.service("echo"))).toBe(definition);
    expect(boundDefinitionOf(definition)!.library).toBe("echo");
    expect(koffi.decode(boundDefinitionOf(definition)!.pointer, "uint32_t")).toBe(koffi.sizeof(echoDefinition));
  });

  it("is bound for the host and registered for nobody when the library keeps it for the host", () => {
    const world = readingWorld();
    const kept = declaration([{ ...echoDefinitionService, hostOnly: true }]);
    const library = alive(world.host.loadLibrary(kept, echoLibraryPath));

    expect(library.described.get("echo")).toBeDefined();
    expect(hostReaches(world, "echo")).toBe(false);
  });

  it("is read by the standard as a service without functions, and needs no release when every service is one", () => {
    const read = realStandard().readLibrary(
      JSON.stringify({ importName: "echo", version: "0.2.0", describedBy: "echo_contracts", services: [{ id: "echo", revision: 1, kind: "definition" }] }),
    );

    expect(read.value).toEqual({ ...definitionOnly, contracts: [] });
    expect(() => alive(readingWorld().host.loadLibrary(read.value!, echoLibraryPath))).not.toThrow();
  });

  it("refuses a declaration the caller built with bytes functions and no release, registering nothing", () => {
    const world = readingWorld();
    const { describedBy: _text, ...built } = declaration([{ id: "echo", revision: 1, functions: [bytesFunction] }]);

    expect(() => world.host.loadLibrary(built, echoLibraryPath)).toThrow(/bytes functions and no release/);
    expect(hostReaches(world, "echo")).toBe(false);
  });

  it("is revoked at the unload while the binary stays open, and a bytes call made after it is still refused", () => {
    const world = readingWorld();
    const library = alive(world.host.loadLibrary(bothKinds, echoLibraryPath));
    const { context, events } = holder(world, "agenda", ["echo", "echo-bytes"]);
    const bytes = context.services.get(context.service<Record<string, (input: Uint8Array) => Uint8Array>>("echo-bytes"))!;
    const unloads = countUnloads(context.services.get(context.service<BoundDefinition>("echo"))!);

    library.unload();

    expect(unloads()).toBe(0);
    expect(revocationOf(events, "echo")).toBeDefined();
    expect(() => bytes.echo!(new Uint8Array([1]))).toThrow(LibraryUnloadedError);
  });

  it("closes the binary at the last definition release though a bytes answer is still held, since it was copied and released before its call answered", () => {
    const world = readingWorld();
    const library = alive(world.host.loadLibrary(bothKinds, echoLibraryPath));
    const { context, events } = holder(world, "agenda", ["echo", "echo-bytes"]);
    const unloads = countUnloads(context.services.get(context.service<BoundDefinition>("echo"))!);
    const kept = context.services.get(context.service<Record<string, (input: Uint8Array) => Uint8Array>>("echo-bytes"))!.echo!(new Uint8Array([4, 2]));

    library.unload();
    revocationOf(events, "echo").release();

    expect(unloads()).toBe(1);
    expect(kept).toEqual(new Uint8Array([4, 2]));
  });

  it("counts a holding a watch made, kept until the watcher releases it, a second release asking the core nothing", () => {
    const sunk: unknown[] = [];
    const world = readingWorld({ onListenerError: (error) => void sunk.push(error) });
    const { context, events } = holder(world, "agenda", ["echo"]);
    const heard: unknown[] = [];
    context.services.watch(context.service<BoundDefinition>("echo"), (definition) => void heard.push(definition));
    const library = alive(world.host.loadLibrary(definitionOnly, echoLibraryPath));
    const unloads = countUnloads(heard[0]);

    library.unload();
    expect(unloads()).toBe(0);
    revocationOf(events, "echo").release();
    revocationOf(events, "echo").release();

    expect(unloads()).toBe(1);
    expect(sunk).toEqual([]);
  });

  it("closes the binary when the host is destroyed, though a holder never released its holding", async () => {
    const world = readingWorld();
    const library = alive(world.host.loadLibrary(definitionOnly, echoLibraryPath));
    const { context } = holder(world, "agenda", ["echo"]);
    const unloads = countUnloads(context.services.get(context.service<BoundDefinition>("echo"))!);

    library.unload();
    expect(unloads()).toBe(0);
    await world.host.destroy();

    expect(unloads()).toBe(1);
  });

  it("is undone as a load that fails partway when one of its ids is taken, closing the binary", () => {
    const world = readingWorld();
    const first = alive(world.host.loadLibrary(definitionOnly, echoLibraryPath));
    const unloads = countUnloads(first.described.get("echo")!);
    const second = declaration([{ id: "echo-other", revision: 1, functions: [] }, echoDefinitionService], null, "echo_both_contracts");

    expect(() => world.host.loadLibrary(second, echoLibraryPath)).toThrow(/echo is already registered/);
    expect(hostReaches(world, "echo-other")).toBe(false);
    first.unload();

    expect(unloads()).toBe(1);
  });
});

describe("a plugin's registration awaiting releases", () => {
  it("tells the plugin once every holding has been released since its unregistration", () => {
    const world = createHostWorld();
    const owner = holder(world, "owner", [], ["owner:feed"]);
    const consumer = holder(world, "consumer", ["owner:feed"]);
    const service = { feed: true };
    const unregister = owner.context.services.register(owner.context.service("owner:feed"), service, { awaitReleases: true });
    expect(consumer.context.services.get(consumer.context.service("owner:feed"))).toBe(service);

    unregister();
    expect(owner.events).toEqual([]);
    revocationOf(consumer.events, "owner:feed").release();

    expect(owner.events).toEqual([{ kind: "holdings-released", id: "owner:feed", service }]);
  });

  it("waits for no plugin the service was withheld from, however that plugin reached for it", async () => {
    const world = createHostWorld();
    const owner = holder(world, "owner", [], ["owner:feed"]);
    const consumer = holder(world, "consumer", ["owner:feed"]);
    const service = { feed: true };
    const unregister = owner.context.services.register(owner.context.service("owner:feed"), service, { awaitReleases: true });
    world.host.withholdFromPlugin(alive(world.host.ledger()).rows.find((row) => row.importName === "consumer")!.plugin, "owner:feed");
    const type = consumer.context.service("owner:feed");
    const heard: unknown[] = [];
    consumer.context.services.watch(type, (_object, change) => heard.push(change));

    expect(consumer.context.services.get(type)).toBeUndefined();
    expect(await consumer.context.services.want(type)).toBeUndefined();
    unregister();

    expect(heard).toEqual([]);
    expect(consumer.events).toEqual([]);
    expect(owner.events).toEqual([{ kind: "holdings-released", id: "owner:feed", service }]);
  });

  it("hands an owner the release event its own release queued, when nothing held the registration then", async () => {
    const world = createHostWorld();
    const owner = holder(world, "owner", [], ["owner:feed"]);
    const service = {};
    owner.context.services.register(owner.context.service("owner:feed"), service, { awaitReleases: true });

    await world.host.release(alive(world.host.ledger()).rows.find((row) => row.importName === "owner")!.plugin);

    expect(owner.events).toEqual([{ kind: "holdings-released", id: "owner:feed", service }]);
  });

  it("hands an owner quarantined since nothing of a release queued after its quarantine, and reports nothing", () => {
    const sunk: unknown[] = [];
    const world = createHostWorld({}, { onListenerError: (error) => void sunk.push(error) });
    const registered = alive(
      world.host.register(
        { importName: "owner", entry: "owner.ts", services: { provides: [{ id: "owner:feed" }] }, capabilities: { provides: ["never-provided"], consumes: [] } },
        { activate() {} },
      ),
    );
    const context = alive(world.host.open(registered.plugin!));
    const events: PluginEvent[] = [];
    context.events.listen((event) => void events.push(event));
    const consumer = holder(world, "consumer", ["owner:feed"]);
    context.services.register(context.service("owner:feed"), {}, { awaitReleases: true });
    consumer.context.services.get(consumer.context.service("owner:feed"));

    expect(alive(world.host.verify(registered.plugin!)).state).toBe("quarantined");
    revocationOf(consumer.events, "owner:feed").release();

    expect(events.filter((event) => event.kind === "holdings-released")).toEqual([]);
    expect(sunk).toEqual([]);
  });
});
