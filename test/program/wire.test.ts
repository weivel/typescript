import { execSync, spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import koffi from "koffi";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executableFileName, sharedLibraryFileName, Status } from "../../src/core/index.ts";
import { copyBytesAt } from "../../src/core/memory.ts";
import { bindDefinitionSynchronously, DescribedCallError, none } from "../../src/host/index.ts";
import { scalarTypes } from "../../src/host/description/scalars.ts";
import { DescribedRole } from "../../src/host/description/layout.ts";
import { readDescription } from "../../src/host/description/reader.ts";
import { defaultWireAddonPath, loadWireAddon, type ConnectAnswer, type WireAddonModule } from "../../src/program/wire/addon.ts";
import { endedWhyOf, EndedWhy, EngineOutcome, engineVersionRead } from "../../src/program/wire/records.ts";
import { Wire, type WireListener, type WireMirror } from "../../src/program/wire/wire.ts";
import type { Standard } from "../../src/standard/index.ts";
import { countedKinds, freeListers, listerAnsweringNullBeside } from "../host/listers.ts";
import { describedDescription } from "../host/world.ts";
import { realStandard, standardLibraryPath } from "../real-standard.ts";
import { fillsAnEndpoint } from "./busy-endpoint.ts";

const testNative = join(import.meta.dirname, "..", "..", "native", "test");
const probePath = join(testNative, sharedLibraryFileName("weivel_standard_wire_probe"));
const probeContract = {
  capability: "wire.probe",
  describe: () => (koffi.load(probePath).func("wire_probe_description", "void *", []) as () => object)(),
};
const mirrorContract = { capability: "described.mirroring", describe: () => describedDescription("described.mirroring") };
type Contract = typeof probeContract;
const opened: Wire[] = [];
/** Tables of the standard a test copied, freed once the wires over them are closed. */
const copiedTables: object[] = [];
const registered: koffi.IKoffiRegisteredCallback[] = [];
const directories: string[] = [];

afterEach(() => {
  opened.splice(0).forEach((wire) => wire.close());
  copiedTables.splice(0).forEach((table) => koffi.free(table));
  registered.splice(0).forEach((callback) => koffi.unregister(callback));
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
  freeListers();
  vi.restoreAllMocks();
});

function contractOf(contract: Contract): { description: ReturnType<typeof readDescription>; pointer: bigint } {
  const standard = realStandard();
  const pointer = contract.describe();
  expect(standard.checkDescription(pointer).status).toBe(Status.Ok);
  return { description: readDescription(pointer), pointer: koffi.address(pointer) };
}

function endpoint(): string {
  const name = `weivel-wire-test-${randomBytes(6).toString("hex")}`;
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\${name}`;
  }
  const directory = mkdtempSync("/tmp/weivel-wire-");
  directories.push(directory);
  return join(directory, "w");
}

function wire(listener: WireListener, contract: Contract, withdrawalMilliseconds?: number, addon = loadWireAddon(defaultWireAddonPath())): Wire {
  const made = new Wire(addon, realStandard(), listener, withdrawalMilliseconds);
  const read = contractOf(contract);
  made.contract(contract.capability, read.description, read.pointer);
  opened.push(made);
  return made;
}

/** The addon while none of its pool's threads is free: its pump is told of each end only once `tells` is called. */
function addonTellingEndsLate(): { addon: WireAddonModule; tells: () => void } {
  const real = loadWireAddon(defaultWireAddonPath());
  const untold: (() => void)[] = [];
  const open: WireAddonModule["open"] = (...given) => {
    const opened = real.open(...given);
    const ended = opened.ended;
    return Object.assign(opened, { ended: (connection: number) => untold.push(() => ended(connection)) });
  };
  return { addon: Object.create(real, { open: { value: open } }) as WireAddonModule, tells: () => untold.splice(0).forEach((tell) => tell()) };
}

/** The addon noting the status each call it serves is answered with, in order. */
function addonNotingAnswers(): { addon: WireAddonModule; statuses: number[] } {
  const real = loadWireAddon(defaultWireAddonPath());
  const statuses: number[] = [];
  const open: WireAddonModule["open"] = (...given) => {
    const opened = real.open(...given);
    const answer = opened.answer;
    return Object.assign(opened, { answer: (call: number, status: number, staged: number) => (statuses.push(status), answer(call, status, staged)) });
  };
  return { addon: Object.create(real, { open: { value: open } }) as WireAddonModule, statuses };
}

/** Holds the event loop until everything the wire was sent has arrived, so one drain hands it over at once. */
function holdTheLoop(milliseconds: number): void {
  const until = performance.now() + milliseconds;
  while (performance.now() < until) {}
}

/** The addon handing over the text `answered` with a length past the end of its record. */
function addonMisreading(answered: string): WireAddonModule {
  const real = loadWireAddon(defaultWireAddonPath());
  const open: WireAddonModule["open"] = (engine, pump, pool, refusalRelease, staging, records, onRecords, ...rest) =>
    real.open(engine, pump, pool, refusalRelease, staging, records, (length) => {
      const drained = Buffer.from(records, 0, length);
      const at = drained.indexOf(answered);
      if (at >= 0) {
        drained.writeUInt32LE(0x7fffffff, at - 4);
      }
      onRecords(length);
    }, ...rest);
  return Object.create(real, { open: { value: open } }) as WireAddonModule;
}

/** Connects once the program at `at` listens; the connection's id. */
function connectsOnceItListens(importer: Wire, at: string, secret: Uint8Array): Promise<number> {
  return vi.waitFor(async () => {
    const answer = await importer.connect(at, secret);
    expect(answer?.outcome).toBe(EngineOutcome.Done);
    return answer!.connection;
  }, { timeout: 10_000, interval: 50 });
}

/** An exporting wire serving `provider` and an importing wire connected to it, resolving the importer's mirror. */
function pair(provider: object, importerListener: WireListener = {}, contract: Contract = probeContract, exporterListener: WireListener = {}, importerAddon?: WireAddonModule, exporterAddon?: WireAddonModule) {
  const exporter = wire(exporterListener, contract, undefined, exporterAddon);
  const at = endpoint();
  const secret = randomBytes(32);
  const exportId = exporter.listen([contract.capability], at, secret) as number;
  const providerId = exporter.provide(exportId, "p", "p", new Map([[contract.capability, provider]]))!;
  let mirrored: (mirror: WireMirror) => void = () => {};
  const mirror = new Promise<WireMirror>((resolve) => (mirrored = resolve));
  const importer: Wire = wire({
    withdrawn: (id) => importer.forget(id),
    ...importerListener,
    mirror: (offered) => {
      importer.mirrored(offered.id, true);
      mirrored(offered);
      importerListener.mirror?.(offered);
    },
  }, contract, undefined, importerAddon);
  importer.connect(at, secret);
  return { exporter, importer, exportId, providerId, probe: mirror.then((offered) => offered.capabilities[0]!.implementation as Record<string, (inputs: object) => Promise<unknown>>) };
}

const scalars = () => ({ inverted: 0, doubled: 0, negated: 0, half: 0, grown: 0 });

describe("the wire between two JavaScript programs", () => {
  it("calls an operation that takes no input", async () => {
    const counts = { reflections: 0, trees: 0, refusals: 0 };
    const { probe: mirror } = pair({ invert: ({ flags }: { flags: number }) => ~flags >>> 0, count_releases: () => counts }, {}, mirrorContract);
    expect(await (await mirror).count_releases!({})).toMatchObject(counts);
  });

  it("tells an answer that does not stage as an unknown outcome, since its provider ran, and logs why", async () => {
    const logged: string[] = [];
    const { exporter, providerId, probe: mirror } = pair({ scalars, find: () => "has\u0000nul" }, {}, probeContract, { log: (_level, text) => logged.push(text) });
    await expect((await mirror).find!({ key: "k", keys: [], bytes: new Uint8Array() })).rejects.toMatchObject({ operation: "find", status: Status.OutcomeUnknown });
    expect(logged.filter((text) => text.includes("NUL"))).toHaveLength(1);
    await exporter.withdraw(providerId);
  });

  it("tells a call its connection broke under as an unknown outcome, and one made after that as refused", async () => {
    let reached: () => void = () => {};
    const serving = new Promise<void>((resolve) => (reached = resolve));
    const { exporter, exportId, probe: mirror } = pair({ scalars: () => new Promise(() => reached()) });
    const called = await mirror;
    const waiting = called.scalars!({ flags: 1 }).catch((error: unknown) => error);
    await serving;
    exporter.accepted(exportId).forEach((connection) => exporter.end(connection));
    expect(await waiting).toMatchObject({ name: "DescribedCallError", operation: "scalars", status: Status.OutcomeUnknown });
    await expect(called.scalars!({ flags: 1 })).rejects.toMatchObject({ status: Status.Refused });
  });

  it.each([
    ["the outcome a call of its own left unknown", Status.OutcomeUnknown],
    ["a status no core publishes", 99],
  ])("hands on %s as an unknown outcome", async (_what, status) => {
    const { probe: mirror } = pair({ scalars: () => Promise.reject(new DescribedCallError("inner", status, null, null)) });
    await expect((await mirror).scalars!({ flags: 1 })).rejects.toMatchObject({ status: Status.OutcomeUnknown });
  });

  it("hands on as an unknown outcome what a method was told by a library whose answer it could not read", async () => {
    const { lister } = listerAnsweringNullBeside(2, countedKinds.texts!);
    const { probe: mirror } = pair({ scalars, find: () => lister.list!() });
    await expect((await mirror).find!({ key: "k", keys: [], bytes: new Uint8Array() })).rejects.toMatchObject({ operation: "find", status: Status.OutcomeUnknown });
  });

  it("hands on as an unknown outcome a status no core publishes that a method was told", async () => {
    const { lister } = listerAnsweringNullBeside(0, countedKinds.texts!, 77);
    const { probe: mirror } = pair({ scalars, find: () => lister.list!() });
    await expect((await mirror).find!({ key: "k", keys: [], bytes: new Uint8Array() })).rejects.toMatchObject({ operation: "find", status: Status.OutcomeUnknown });
  });

  it("tells an answer it cannot read of another program as an unknown outcome", async () => {
    const { probe: mirror } = pair({ scalars, find: () => "misread" }, {}, probeContract, {}, addonMisreading("misread"));
    await expect((await mirror).find!({ key: "k", keys: [], bytes: new Uint8Array() })).rejects.toMatchObject({
      operation: "find",
      status: Status.OutcomeUnknown,
      detail: expect.stringMatching(/could not be read/),
    });
  });

  it("tells every call still waiting when it closes as an unknown outcome", async () => {
    const { importer, probe: mirror } = pair({ scalars: () => new Promise(() => {}) });
    const waiting = (await mirror).scalars!({ flags: 1 });
    importer.close();
    await expect(waiting).rejects.toMatchObject({ status: Status.OutcomeUnknown });
  });

  it("releases every handle as it closes, one a running method was handed only once that settled", async () => {
    const released: unknown[] = [];
    const held = { walk: "under a call" };
    const idle = { walk: "under none" };
    const cursors = [held, idle];
    const settles: ((moved: number) => void)[] = [];
    const { exporter, probe: mirror } = pair({
      open: () => cursors.shift(),
      step: () => new Promise<number>((resolve) => settles.push(resolve)),
      release_cursor: (handle: unknown) => released.push(handle),
    });
    const probe = await mirror;
    const cursor = (await probe.open!({ label: "held" })) as { release(): void };
    await probe.open!({ label: "idle" });
    const stepping = Promise.allSettled([1, 2].map(() => probe.step!({ cursor, points: [] })));
    await vi.waitFor(() => expect(settles).toHaveLength(2));
    exporter.close();
    expect(released).toEqual([idle]);
    settles[0]!(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(released).toEqual([idle]);
    settles[1]!(1);
    await vi.waitFor(() => expect(released).toEqual([idle, held]));
    for (const outcome of await stepping) {
      expect(outcome).toMatchObject({ reason: { status: Status.OutcomeUnknown } });
    }
  });

  it("releases the handle a method answers once the wire closed under it", async () => {
    const released: unknown[] = [];
    const late = { walk: "late" };
    let answers: ((cursor: object) => void) | undefined;
    const { exporter, probe: mirror } = pair({
      open: () => new Promise<object>((resolve) => (answers = resolve)),
      release_cursor: (handle: unknown) => released.push(handle),
    });
    const opening = (await mirror).open!({ label: "late" });
    await vi.waitFor(() => expect(answers).toBeDefined());
    exporter.close();
    answers!(late);
    await expect(opening).rejects.toMatchObject({ status: Status.OutcomeUnknown });
    await vi.waitFor(() => expect(released).toEqual([late]));
  });

  it.each([
    ["null", () => { throw null; }],
    ["a value with no text", () => { throw Object.create(null); }],
  ])("runs every release a method kept past the close though each throws %s and the log throws too", async (_, fails) => {
    let released = 0;
    let settles: ((moved: number) => void) | undefined;
    const twice = { walk: "opened twice" };
    const { exporter, probe: mirror } = pair({
      open: () => twice,
      step: () => new Promise<number>((resolve) => (settles = resolve)),
      release_cursor: () => (released++, fails()),
    }, {}, probeContract, { log: () => { throw new Error("the log threw"); } });
    const probe = await mirror;
    const cursor = await probe.open!({ label: "once" });
    await probe.open!({ label: "again" });
    const stepping = expect(probe.step!({ cursor, points: [] })).rejects.toMatchObject({ status: Status.OutcomeUnknown });
    await vi.waitFor(() => expect(settles).toBeDefined());
    exporter.close();
    await stepping;
    expect(released).toBe(0);
    settles!(1);
    await vi.waitFor(() => expect(released).toBe(2));
  });

  it("answers a call whose method throws a value with no text", async () => {
    const { probe: mirror } = pair({ scalars: () => { throw Object.create(null); } });
    await expect((await mirror).scalars!({ flags: 1 })).rejects.toMatchObject({ status: Status.Refused });
  });

  it("begins no method once a method closed the wire, and refuses the calls it had not begun", async () => {
    const seen: string[] = [];
    const { addon, statuses } = addonNotingAnswers();
    const made = pair({
      open: () => ({}),
      scalars: () => (made.exporter.close(), seen.push("closed"), scalars()),
      step: () => (seen.push("step"), 1),
      release_cursor: () => seen.push("released"),
    }, {}, probeContract, {}, undefined, addon);
    const probe = await made.probe;
    const cursor = await probe.open!({ label: "held" });
    statuses.length = 0;
    const calls = [probe.scalars!({ flags: 1 }), ...Array.from({ length: 4 }, () => probe.step!({ cursor, points: [] }))];
    holdTheLoop(100);
    const outcomes = await Promise.allSettled(calls);
    expect(outcomes.every((outcome) => outcome.status === "rejected")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen).toEqual(["released", "closed"]);
    expect(statuses).toEqual([Status.OutcomeUnknown, ...Array.from({ length: 4 }, () => Status.Refused)]);
  });

  it("rejects a call made through a mirror once its own wire closed, rather than throwing", async () => {
    const { importer, probe: mirror } = pair({ scalars });
    const probe = await mirror;
    importer.close();
    await expect(Promise.resolve(probe.scalars!({ flags: 1 }))).rejects.toMatchObject({ operation: "scalars", status: Status.Refused });
  });

  it("refuses a u32 out of range or not whole before anything crosses", async () => {
    const seen: unknown[] = [];
    const { probe: mirror } = pair({ scalars: (inputs: { flags: number }) => (seen.push(inputs.flags), scalars()) });
    const called = await mirror;
    for (const flags of [2 ** 32 + 5, -1, 1.9]) {
      await expect(called.scalars!({ flags })).rejects.toThrow(/whole number/);
    }
    expect(seen).toEqual([]);
  });

  it("dispatches every record after one whose listener throws, and surfaces the first throw of a batch", async () => {
    const surfaced: unknown[] = [];
    const realSetImmediate = globalThis.setImmediate;
    vi.spyOn(globalThis, "setImmediate").mockImplementation(((callback: () => void) => {
      try {
        callback();
      } catch (error) {
        surfaced.push(error);
      }
      return realSetImmediate(() => {});
    }) as typeof setImmediate);
    let listed = false;
    const listener: WireListener = {
      mirror: () => {
        throw new Error("the first threw");
      },
      listed: () => {
        listed = true;
        throw new Error("the second threw");
      },
    };
    const { probe: mirror } = pair({ scalars }, listener);
    holdTheLoop(200);
    await mirror;
    await vi.waitFor(() => expect(listed).toBe(true));
    expect(surfaced.map((error) => (error as Error).message)).toEqual(["the first threw"]);
  });
});

/** The standard serving a copy of its table `name` that `change` wrote to, the table beginning with its size. */
function standardWithTable(name: "engine" | "pool", change: (table: object) => void): Standard {
  const real = realStandard();
  const tables = real.wireTables(engineVersionRead)!;
  const size = koffi.decode(pointerAt(tables[name]), "uint32_t") as number;
  const table = koffi.alloc("uint8_t", size) as object;
  copiedTables.push(table);
  koffi.encode(table, 0, "uint8_t", copyBytesAt(pointerAt(tables[name]), size), size);
  change(table);
  return Object.create(real, { wireTables: { value: () => ({ ...tables, [name]: koffi.address(table) }) } }) as Standard;
}

describe("the engine's version", () => {
  function standardServing(version: number): Standard {
    return standardWithTable("engine", (table) => koffi.encode(table, koffi.sizeof("uint32_t"), "uint32_t", version));
  }

  function opensOver(version: number): void {
    opened.push(new Wire(loadWireAddon(), standardServing(version), {}));
  }

  it.each([engineVersionRead - 1, engineVersionRead + 1])("%i is refused by the addon, which was built for another", (version) => {
    expect(() => opensOver(version)).toThrow("of this addon's version");
  });

  it("is taken when it is the addon's own", () => {
    expect(() => opensOver(engineVersionRead)).not.toThrow();
  });

  it.each([engineVersionRead - 1, engineVersionRead + 1])("%i is refused when the addon says it, whose records would be read wrongly", (version) => {
    const addon = Object.create(loadWireAddon(), { engineVersion: { value: version } }) as WireAddonModule;
    expect(() => new Wire(addon, realStandard(), {})).toThrow(`built for version ${version} of the wire engine, and this package reads version ${engineVersionRead}`);
  });
});

/** How much more memory the process holds than `before`, in MiB. */
function megabytesSince(before: number): number {
  return (process.memoryUsage().rss - before) / 2 ** 20;
}

describe("a connect the wire's pool has no thread for", () => {
  it("is answered as not begun at once, by no promise", async () => {
    const refuses = koffi.register(() => 0, koffi.pointer(koffi.proto("int", ["void *", "void *", "uint32_t"])));
    registered.push(refuses);
    const submitAt = 2 * koffi.sizeof("void *");
    const importer = new Wire(loadWireAddon(), standardWithTable("pool", (table) => koffi.encode(table, submitAt, "void *", refuses)), {});
    opened.push(importer);
    expect(importer.connect(endpoint(), randomBytes(32))).toBeUndefined();
  });
});

describe("what a connect copied", () => {
  const megabytes = 16;
  const connects = 24;
  const kept = (megabytes * connects) / 2;
  const unreachable = "u".repeat(megabytes * 2 ** 20);

  it("is freed once it answered", async () => {
    const importer = wire({}, probeContract);
    expect((await importer.connect(unreachable, randomBytes(32)))!.outcome).not.toBe(EngineOutcome.Done);
    const before = process.memoryUsage().rss;
    for (let connect = 0; connect < connects; connect++) {
      await importer.connect(unreachable, randomBytes(32));
    }
    expect(megabytesSince(before)).toBeLessThan(kept);
  }, 60_000);

  /**
   * @implNote C reads the endpoint to its NUL, so each connect waits there and its copy is large all the same. The first
   * worker only warms up, since an allocator keeps freed memory for the next one, where copies left behind add up.
   */
  it("is freed when the end of its worker gives it up, the answer told to nobody", async () => {
    const at = endpoint();
    const { stops } = await fillsAnEndpoint(at);
    const workerData = { standardPath: standardLibraryPath, addonPath: defaultWireAddonPath(), probePath, waitingAt: `${at}\0${unreachable}`, connects };
    const bundle = await bundlesTheWorker();
    const endsAWorker = async (): Promise<void> => {
      const worker = new Worker(bundle, { workerData });
      await new Promise((resolve, reject) => worker.once("message", resolve).once("error", reject));
      await worker.terminate();
      await new Promise((resolve) => setTimeout(resolve, 500));
    };
    await endsAWorker();
    const before = process.memoryUsage().rss;
    await endsAWorker();
    await endsAWorker();
    await stops();
    await vi.waitFor(() => expect(megabytesSince(before)).toBeLessThan(megabytes * connects), { timeout: 10_000, interval: 100 });
  }, 60_000);
});

async function bundlesTheWorker(): Promise<string> {
  const outfile = join(import.meta.dirname, "..", "..", "build", "tests", "wire-worker.mjs");
  await build({ entryPoints: [join(import.meta.dirname, "wire-worker.ts")], outfile, bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "silent" });
  return outfile;
}

describe("a connect at an endpoint that takes nobody", () => {
  const busy: { stops(): Promise<unknown> }[] = [];
  afterEach(async () => {
    await Promise.all(busy.splice(0).map((filled) => filled.stops()));
  });

  async function waitsAtOne(): Promise<{ importer: Wire; answer: Promise<ConnectAnswer> }> {
    const at = endpoint();
    busy.push(await fillsAnEndpoint(at));
    const importer = wire({}, probeContract);
    const answer = importer.connect(at, randomBytes(32))!;
    expect(await Promise.race([answer, new Promise((resolve) => setTimeout(resolve, 200, "waits"))])).toBe("waits");
    return { importer, answer };
  }

  it("is given up by stopConnecting, as is one made later", async () => {
    const { importer, answer } = await waitsAtOne();
    const asked = performance.now();
    importer.stopConnecting();
    expect((await answer).outcome).toBe(EngineOutcome.Ended);
    expect(performance.now() - asked).toBeLessThan(2_000);
    expect((await importer.connect(endpoint(), randomBytes(32)))!.outcome).toBe(EngineOutcome.Ended);
  }, 20_000);

  it("is answered when its wire closes", async () => {
    const { importer, answer } = await waitsAtOne();
    const asked = performance.now();
    importer.close();
    expect(performance.now() - asked).toBeLessThan(2_000);
    expect((await answer).outcome).toBe(EngineOutcome.Ended);
  }, 20_000);

  it("holds up no worker that ends", async () => {
    const at = endpoint();
    busy.push(await fillsAnEndpoint(at));
    const worker = new Worker(await bundlesTheWorker(), { workerData: { standardPath: standardLibraryPath, addonPath: defaultWireAddonPath(), probePath, waitingAt: at } });
    await new Promise((resolve, reject) => worker.once("message", resolve).once("error", reject));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const asked = performance.now();
    await worker.terminate();
    expect(performance.now() - asked).toBeLessThan(2_000);
  }, 20_000);
});

describe("the end of a connection", () => {
  it("names the export that served it, and none on the importer's side", async () => {
    const ends: { side: string; why: number; exportId: number }[] = [];
    const notes = (side: string): WireListener => ({ ended: (_connection, why, _detail, exportId) => ends.push({ side, why, exportId }) });
    const exporter = wire(notes("exporter"), probeContract);
    const at = endpoint();
    const secret = randomBytes(32);
    exporter.listen([mirrorContract.capability], endpoint(), secret);
    const exportId = exporter.listen([probeContract.capability], at, secret) as number;
    let listed: () => void = () => {};
    const hearsTheList = new Promise<void>((resolve) => (listed = resolve));
    const importer = wire({ ...notes("importer"), listed: () => listed() }, probeContract);
    const { connection } = (await importer.connect(at, secret))!;
    await hearsTheList;
    importer.end(connection);
    await vi.waitFor(() => expect(ends).toHaveLength(2));
    expect(ends).toContainEqual({ side: "importer", why: EndedWhy.Host, exportId: 0 });
    expect(ends).toContainEqual({ side: "exporter", why: EndedWhy.Closed, exportId });
  });

  it("is a fault of the protocol for a reason this package does not know", () => {
    expect(Object.values(EndedWhy).map(endedWhyOf)).toEqual(Object.values(EndedWhy));
    expect([0, 9, 4096].map(endedWhyOf)).toEqual([EndedWhy.Protocol, EndedWhy.Protocol, EndedWhy.Protocol]);
  });
});

describe("the connections an export accepted", () => {
  it("leaves out one whose end was told, before the pump lets go of it and after", async () => {
    const { addon, tells } = addonTellingEndsLate();
    let ended: () => void = () => {};
    let connected: () => void = () => {};
    const exporter = wire({ ended: () => ended() }, probeContract, undefined, addon);
    const at = endpoint();
    const secret = randomBytes(32);
    const exportId = exporter.listen([probeContract.capability], at, secret) as number;
    const connect = async (): Promise<() => Promise<void>> => {
      const listed = new Promise<void>((resolve) => (connected = resolve));
      const importer = wire({ listed: () => connected() }, probeContract);
      const { connection } = (await importer.connect(at, secret))!;
      await listed;
      return async () => {
        const told = new Promise<void>((resolve) => (ended = resolve));
        importer.end(connection);
        await told;
      };
    };
    const endFirst = await connect();
    const [first] = exporter.accepted(exportId);
    const endSecond = await connect();

    await endFirst();
    const besideTheEnded = exporter.accepted(exportId);
    expect(besideTheEnded).toHaveLength(1);
    expect(besideTheEnded).not.toContain(first);

    tells();
    await endSecond();
    expect(exporter.accepted(exportId)).toEqual([]);
  });
});

describe("a mirror's surface", () => {
  it("offers the operations a bound C definition of its contract offers, and no release", async () => {
    let entry = 0;
    const { importer, probe: mirror } = pair({ scalars }, { mirror: (offered) => (entry = offered.capabilities[0]!.entry) });
    const offered = await mirror;
    const bound = bindDefinitionSynchronously(pointerAt(importer.standIn(entry)!), probeContract.describe());
    expect(Object.keys(offered).sort()).toEqual(Object.keys(bound).sort());
    expect(Object.keys(offered).filter((name) => name.startsWith("release_"))).toEqual([]);
  });

  it("frees a handle it was answered once that handle is released, and only once", async () => {
    const released: unknown[] = [];
    const cursor = { walk: "the provider's cursor" };
    const { probe: mirror } = pair({ open: () => cursor, release_cursor: (handle: unknown) => released.push(handle) });
    const opened = (await (await mirror).open!({ label: "walk" })) as { release(): void };
    opened.release();
    opened.release();
    await vi.waitFor(() => expect(released).toEqual([cursor]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(released).toEqual([cursor]);
  });
});

/** A pointer object for `address`, as koffi reads one back from memory. */
function pointerAt(address: bigint): object {
  const slot = koffi.alloc("uint64_t", 1) as object;
  koffi.encode(slot, "uint64_t", address);
  const pointer = koffi.decode(slot, "void *") as object;
  koffi.free(slot);
  return pointer;
}

describe("a C caller in a JavaScript program", () => {
  it("calls a C provider in another program through the engine's stand-in, on the marked event loop", async () => {
    const at = endpoint();
    const secret = randomBytes(32);
    const server = spawn(join(testNative, executableFileName("weivel-benchmark-cross-process")), ["serve-engine", at], {
      env: { ...process.env, WEIVEL_BENCHMARK_CROSS_PROCESS_SECRET: secret.toString("hex") },
      stdio: "ignore",
    });
    try {
      let mirrored: (mirror: WireMirror) => void = () => {};
      const mirror = new Promise<WireMirror>((resolve) => (mirrored = resolve));
      const importer: Wire = wire(
        {
          mirror: (offered) => {
            importer.mirrored(offered.id, true);
            mirrored(offered);
          },
          withdrawn: (id) => importer.forget(id),
        },
        probeContract,
      );
      const connected = await connectsOnceItListens(importer, at, secret);
      const offered = (await mirror).capabilities.find((capability) => capability.capability === "wire.probe")!;
      const address = importer.standIn(offered.entry);
      expect(address).not.toBeNull();
      const contract = contractOf(probeContract);
      const standIn = bindDefinitionSynchronously(pointerAt(address!), probeContract.describe());
      expect(contract.description.operations.some((operation) => operation.name === "scalars")).toBe(true);
      expect(standIn.scalars!({ flags: 5, big: 4, delta: -7, ratio: 9, amount: 2 })).toEqual({ inverted: ~5 >>> 0, doubled: 8, negated: 7, half: 4.5, grown: 3 });
    } finally {
      server.kill();
    }
  }, 30_000);
});

type Probe = Record<string, (inputs?: object) => Promise<unknown>>;

function probeDescriptionPointer(): object {
  return probeContract.describe();
}

/** The C definition the engine stands for a mirror's entry, bound as any C definition is: the same provider, both ways. */
function boundStandIn(importer: Wire, entry: number): Probe {
  return bindDefinitionSynchronously(pointerAt(importer.standIn(entry)!), probeDescriptionPointer()) as unknown as Probe;
}

/** The kit's `serve-probe` peer, a C exporter of the whole probe, with each line it printed for a call or release. */
function probePeer(at: string, secret: Buffer) {
  const peer = spawn(join(testNative, executableFileName("weivel-benchmark-cross-process")), ["serve-probe", at], {
    env: { ...process.env, WEIVEL_BENCHMARK_CROSS_PROCESS_SECRET: secret.toString("hex") },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const lines: string[] = [];
  let partial = "";
  peer.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const read = (partial + chunk).split(/\r?\n/);
    partial = read.pop()!;
    lines.push(...read);
  });
  return { peer, lines };
}

/** A JavaScript importer connected to the peer at `at`, its mirror of the probe, and each mirror it saw withdrawn. */
async function mirrorOfPeer(at: string, secret: Buffer) {
  const withdrawn: number[] = [];
  let mirrored: (mirror: WireMirror) => void = () => {};
  const mirror = new Promise<WireMirror>((resolve) => (mirrored = resolve));
  const importer: Wire = wire(
    {
      mirror: (offered) => {
        importer.mirrored(offered.id, true);
        mirrored(offered);
      },
      withdrawn: (id) => {
        withdrawn.push(id);
        importer.forget(id);
      },
    },
    probeContract,
  );
  await connectsOnceItListens(importer, at, secret);
  const offered = await mirror;
  const { entry, implementation } = offered.capabilities.find((capability) => capability.capability === "wire.probe")!;
  return { id: offered.id, probe: implementation as Probe, bound: () => boundStandIn(importer, entry), withdrawn };
}

describe("a JavaScript consumer of a C provider in another program", () => {
  const peers: ReturnType<typeof spawn>[] = [];
  afterEach(() => {
    peers.splice(0).forEach((peer) => peer.kill());
  });

  async function connected() {
    const at = endpoint();
    const secret = randomBytes(32);
    const { peer, lines } = probePeer(at, secret);
    peers.push(peer);
    return { peer, lines, ...(await mirrorOfPeer(at, secret)) };
  }

  it("calls scalars and hears each answered", async () => {
    const { probe, lines } = await connected();
    expect(await probe.scalars!({ flags: 5, big: 4, delta: -7, ratio: 9, amount: 2 })).toEqual({ inverted: ~5 >>> 0, doubled: 8, negated: 7, half: 4.5, grown: 3 });
    await vi.waitFor(() => expect(lines).toContain("called scalars"));
  }, 30_000);

  it("hands a value tree across and is answered the same tree", async () => {
    const { probe, lines } = await connected();
    const value = { name: "tree", items: [1, "two", null, false, { deep: [true] }] };
    expect(await probe.tree!({ value })).toEqual(value);
    await vi.waitFor(() => expect(lines).toEqual(expect.arrayContaining(["called tree", "released tree"])));
  }, 30_000);

  it("opens a cursor, steps it and releases it, the peer hearing the release once", async () => {
    const { probe, lines } = await connected();
    const cursor = (await probe.open!({ label: "walk" })) as { release(): void };
    expect(await probe.step!({ cursor, points: [{ label: "a", x: 1, y: 1.5 }, { label: "b", x: 2, y: 2.5 }] })).toBe(2);
    expect(await probe.step!({ cursor, points: [{ label: "c", x: 3, y: 3.5 }] })).toBe(3);
    cursor.release();
    cursor.release();
    await vi.waitFor(() => expect(lines).toContain("released cursor walk"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(lines.filter((line) => line.startsWith("released cursor"))).toEqual(["released cursor walk"]);
    expect(lines.filter((line) => line === "called step walk")).toHaveLength(2);
  }, 30_000);

  it("hands an outline across through its next and content and is answered it whole", async () => {
    const { probe, lines } = await connected();
    const inside = { label: "inside", depth: 1, content: [] };
    const node = { label: "root", depth: 0, next: { label: "after", depth: 0, content: [inside] }, content: [inside] };
    expect(await probe.outline!({ node })).toEqual({ root: node });
    await vi.waitFor(() => expect(lines).toEqual(expect.arrayContaining(["called outline root", "released outline"])));
  }, 30_000);

  it("rejects a call the peer refuses with its detail and fix", async () => {
    const { probe, lines } = await connected();
    expect(await probe.find!({ key: "b", keys: ["a", "b"], bytes: new Uint8Array() })).toBe("b");
    const refused = await probe.find!({ key: "z", keys: ["a"], bytes: new Uint8Array() }).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(DescribedCallError);
    expect(refused).toMatchObject({ operation: "find", status: Status.Refused, detail: "the key is not among the keys", fix: "hand a key the keys hold" });
    await vi.waitFor(() => expect(lines).toEqual(expect.arrayContaining(["called find b", "called find z", "released refusal"])));
  }, 30_000);

  it("rejects a call made once the peer was killed, and withdraws the mirror", async () => {
    const { peer, probe, id, withdrawn } = await connected();
    const exited = once(peer, "exit");
    peer.kill();
    await exited;
    const ended = "the connection to the program providing it ended";
    const first = await probe.find!({ key: "b", keys: ["b"], bytes: new Uint8Array() }).then(() => undefined, (error: unknown) => error);
    expect([Status.Refused, Status.OutcomeUnknown]).toContain((first as DescribedCallError).status);
    await vi.waitFor(() => expect(withdrawn).toEqual([id]), { timeout: 10_000 });
    await expect(probe.find!({ key: "b", keys: ["b"], bytes: new Uint8Array() })).rejects.toThrow(ended);
  }, 30_000);
});

describe("a C caller on the marked loop whose call is served by calling back into this program", () => {
  it.each([
    ["through a call the handler makes", "staged"],
    ["through a C call the handler makes synchronously", "synchronous"],
  ])("is refused at once rather than waiting for the loop it holds, %s (spec 10.7)", async (_how, mode) => {
    const peerBundle = join(import.meta.dirname, "..", "..", "build", "tests", "b2-peer.mjs");
    await build({ entryPoints: [join(import.meta.dirname, "b2-peer.ts")], outfile: peerBundle, bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "silent" });
    let mirrored: (mirror: WireMirror) => void = () => {};
    const mirror = new Promise<WireMirror>((resolve) => (mirrored = resolve));
    const side: Wire = wire(
      {
        mirror: (offered) => {
          side.mirrored(offered.id, true);
          mirrored(offered);
        },
        withdrawn: (id) => side.forget(id),
      },
      probeContract,
    );
    const endA = endpoint();
    const secret = randomBytes(32);
    const exportA = side.listen(["wire.probe"], endA, secret) as number;
    side.provide(exportA, "pa", "pa", new Map([["wire.probe", { scalars: ({ flags }: { flags: number }) => ({ inverted: ~flags >>> 0, doubled: 1, negated: 2, half: 3, grown: 4 }) }]]));
    const peer = spawn(process.execPath, [peerBundle, standardLibraryPath, defaultWireAddonPath(), probePath, endA, secret.toString("hex"), mode], { stdio: ["pipe", "pipe", "inherit"] });
    try {
      const endB = await new Promise<string>((resolve) => peer.stdout!.once("data", (chunk: Buffer) => resolve(chunk.toString().trim())));
      side.connect(endB, secret);
      const offered = (await mirror).capabilities[0]!;
      const standIn = bindDefinitionSynchronously(pointerAt(side.standIn(offered.entry)!), probeContract.describe());
      const startedAt = Date.now();
      expect(() => standIn.scalars!({ flags: 7, big: 1, delta: 1, ratio: 1, amount: 1 })).toThrow(DescribedCallError);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      peer.stdin!.end();
      peer.kill();
    }
  }, 60_000);
});

function threadCount(): number {
  if (process.platform === "win32") {
    return Number(execSync(`powershell -NoProfile -Command "(Get-Process -Id ${process.pid}).Threads.Count"`).toString().trim());
  }
  if (process.platform === "darwin") {
    return execSync(`ps -M -p ${process.pid}`).toString().trim().split("\n").length - 1;
  }
  return Number(/Threads:\s+(\d+)/.exec(readFileSync("/proc/self/status", "utf8"))![1]);
}

describe("a wire's life", () => {
  it("starts a withdrawal's wait from the time of the withdrawal, however long the wire was idle", async () => {
    let endedAt = 0;
    const exporter = wire({ ended: () => (endedAt = Date.now()) }, probeContract, 1_000);
    const at = endpoint();
    const secret = randomBytes(32);
    const exportId = exporter.listen(["wire.probe"], at, secret) as number;
    const providerId = exporter.provide(exportId, "p", "p", new Map([["wire.probe", { scalars }]]))!;
    let mirrored: () => void = () => {};
    const mirror = new Promise<void>((resolve) => (mirrored = resolve));
    const importer: Wire = wire({ mirror: (offered) => (importer.mirrored(offered.id, true), mirrored()), withdrawn: () => {} }, probeContract);
    importer.connect(at, secret);
    await mirror;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const withdrawnAt = Date.now();
    void exporter.withdraw(providerId);
    await vi.waitFor(() => expect(endedAt).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });
    expect(endedAt - withdrawnAt).toBeGreaterThanOrEqual(800);
  }, 30_000);

  it("ends a withdrawal's wait though the timer set for it comes before the time is over", async () => {
    let ahead = 0;
    const addon = loadWireAddon(defaultWireAddonPath());
    let endedAt = 0;
    const exporter = wire({ ended: () => (endedAt = Date.now()) }, probeContract, 1_000, Object.create(addon, { now: { value: () => addon.now() + ahead } }) as WireAddonModule);
    const at = endpoint();
    const secret = randomBytes(32);
    const exportId = exporter.listen(["wire.probe"], at, secret) as number;
    const providerId = exporter.provide(exportId, "p", "p", new Map([["wire.probe", { scalars }]]))!;
    let mirrored: () => void = () => {};
    const mirror = new Promise<void>((resolve) => (mirrored = resolve));
    const importer: Wire = wire({ mirror: (offered) => (importer.mirrored(offered.id, true), mirrored()), withdrawn: () => {} }, probeContract);
    importer.connect(at, secret);
    await mirror;
    await new Promise((resolve) => setTimeout(resolve, 200));

    ahead = 300;
    void exporter.withdraw(providerId);
    await new Promise((resolve) => setTimeout(resolve, 200));
    ahead = 0;

    await vi.waitFor(() => expect(endedAt).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });
  }, 30_000);

  it("frees a wire left open when its worker ends, so terminated workers leave no threads behind", async () => {
    const workerBundle = await bundlesTheWorker();
    const workerData = { standardPath: standardLibraryPath, addonPath: defaultWireAddonPath(), probePath: probePath };
    const counts: number[] = [];
    for (let round = 0; round < 5; round++) {
      const worker = new Worker(workerBundle, { workerData });
      await new Promise((resolve, reject) => worker.once("message", resolve).once("error", reject));
      await worker.terminate();
      await new Promise((resolve) => setTimeout(resolve, 500));
      counts.push(threadCount());
    }
    expect(counts[4]! - counts[1]!).toBeLessThanOrEqual(2);
  }, 120_000);

  it("survives a worker that alone loaded the addon ending while its teardown still runs", async () => {
    const bundles = join(import.meta.dirname, "..", "..", "build", "tests");
    const workerBundle = join(bundles, "wire-worker.mjs");
    const mainBundle = join(bundles, "worker-only.mjs");
    for (const [entry, outfile] of [["wire-worker.ts", workerBundle], ["worker-only.ts", mainBundle]] as const) {
      await build({ entryPoints: [join(import.meta.dirname, entry)], outfile, bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "silent" });
    }
    const child = spawn(process.execPath, [mainBundle, workerBundle, standardLibraryPath, defaultWireAddonPath(), probePath], { stdio: ["ignore", "pipe", "inherit"] });
    let printed = "";
    child.stdout!.on("data", (chunk: Buffer) => (printed += chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    expect({ code, printed: printed.includes("ended") }).toEqual({ code: 0, printed: true });
  }, 120_000);
});

/** A sample's member of each kind the contract has, left out, empty and holding something. */
const membersByKind: Readonly<Record<string, readonly object[]>> = {
  "a text": [{}, { label: "" }, { label: "a" }],
  texts: [{}, { tags: [] }, { tags: ["a", null, ""] }],
  bytes: [{}, { bytes: new Uint8Array(0) }, { bytes: new Uint8Array([0, 255]) }],
  "a struct": [{}, { origin: {} }, { origin: { label: "o", x: 1, y: 1.5 } }],
  "a pointer to a struct": [{}, { best: {} }, { best: { label: "b", x: 2, y: 2.5 } }],
  "an array of structs": [{}, { points: [] }, { points: [{}, { label: "p", x: 3, y: 3.5 }] }],
  "an array of u32": [{}, { numbers: [] }, { numbers: [0, 7] }],
  "an array of f64": [{}, { ratios: [] }, { ratios: [0.5] }],
  "a value": [{}, { held: null }, { held: [] }, { held: {} }, { held: { list: [null, ""], record: {} } }],
  "a pointer to a value": [{}, { extra: none }, { extra: null }, { extra: "x" }],
  "an array of values": [{}, { values: [] }, { values: [null, 0, "", [], {}] }],
  scalars: [{}, { shade: 1, big: 2 ** 40, delta: -1, ratio: 0.5, amount: 2 }],
};

describe("an answer read through a mirror and through a bound C definition of one provider", () => {
  const peers: ReturnType<typeof spawn>[] = [];
  afterEach(() => {
    peers.splice(0).forEach((peer) => peer.kill());
  });

  async function connected() {
    const at = endpoint();
    const secret = randomBytes(32);
    const { peer } = probePeer(at, secret);
    peers.push(peer);
    const { probe, bound } = await mirrorOfPeer(at, secret);
    return { mirror: probe, bound: bound() };
  }

  it.each(Object.entries(membersByKind))("is the same for %s, and each is an input of the other", async (_kind, samples) => {
    const { mirror, bound } = await connected();
    for (const sample of samples) {
      const mirrored = (await mirror.reflect!({ sample })) as { sample: object };
      const read = (await bound.reflect!({ sample })) as { sample: object };
      expect(mirrored).toStrictEqual(read);
      expect(await bound.reflect!({ sample: mirrored.sample })).toStrictEqual(read);
      expect(await mirror.reflect!({ sample: read.sample })).toStrictEqual(mirrored);
    }
  }, 30_000);

  it("is the same for a struct pointing at its own kind, however deep its NULLs lie", async () => {
    const { mirror, bound } = await connected();
    for (const node of [{}, { next: {}, content: [] }, { label: "a", depth: 1, next: { content: [{ next: {} }] }, content: [{}, { label: "" }] }]) {
      const mirrored = (await mirror.outline!({ node })) as { root: object };
      expect(mirrored).toStrictEqual(await bound.outline!({ node }));
      expect(await bound.outline!({ node: mirrored.root })).toStrictEqual(mirrored);
    }
  }, 30_000);

  it("is the same for a record holding the key __proto__", async () => {
    const { mirror, bound } = await connected();
    const value = JSON.parse('{"__proto__": {"a": 1}, "b": 2}') as object;
    const mirrored = await mirror.tree!({ value });
    expect(Object.keys(mirrored as object)).toEqual(["__proto__", "b"]);
    expect(mirrored).toStrictEqual(await bound.tree!({ value }));
  }, 30_000);
});

describe("an operation answering OK and leaving its answer as it was handed", () => {
  const registered: koffi.IKoffiRegisteredCallback[] = [];
  const blocks: object[] = [];
  afterEach(() => {
    registered.splice(0).forEach((callback) => koffi.unregister(callback));
    blocks.splice(0).forEach((block) => koffi.free(block));
  });

  /** A C definition of the probe whose every operation answers OK and writes nothing, bound. */
  function untouching(): Probe {
    const { description } = contractOf(probeContract);
    const { size } = description.types.find((type) => type.name === description.definition)!;
    const block = koffi.alloc("uint8_t", size) as object;
    blocks.push(block);
    koffi.encode(block, 0, "uint8_t", new Uint8Array(size), size);
    koffi.encode(block, 0, "uint32_t", size);
    for (const operation of description.operations) {
      const types = operation.parameters.map((parameter) => (parameter.role === DescribedRole.Input ? scalarTypes[parameter.kind] : undefined) ?? "void *");
      const callback = koffi.register(() => 0, koffi.pointer(koffi.proto("int", types)));
      registered.push(callback);
      koffi.encode(block, operation.offset, "void *", callback);
    }
    return bindDefinitionSynchronously(block, probeDescriptionPointer()) as unknown as Probe;
  }

  it.each(["reflect", "tree", "find", "scalars", "open", "step", "outline"])("%s resolves with the same through a mirror and through a bound C definition", async (operation) => {
    const { probe } = pair({ [operation]: () => undefined });
    const mirror = await probe;
    expect(await mirror[operation]!({})).toStrictEqual(await untouching()[operation]!({}));
  });
});
