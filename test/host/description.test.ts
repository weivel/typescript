import { readFileSync } from "node:fs";
import { join } from "node:path";
import koffi from "koffi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmbeddedNulError, Status } from "../../src/core/index.ts";
import type { RevokedPluginEvent } from "../../src/context/index.ts";
import {
  boundDefinitionOf,
  DescribedCallError,
  LibraryUnloadedError,
  none,
  OutOfMemoryError,
  type BoundDefinition,
  type ContractsReader,
  type DescribedHandle,
  type LibraryContracts,
  type LoadedLibrary,
} from "../../src/host/index.ts";
import type { LibraryDeclaration } from "../../src/standard/index.ts";
import { realStandard } from "../real-standard.ts";
import { activated, alive, createHostWorld, describedLibraryPath, plugin, pluginDirectory, registerDirectory, type HostWorld } from "./world.ts";

const fixtureDirectory = join(import.meta.dirname, "..", "..", "siblings", "standard", "test", "described");
const mirrorId = "described-mirror";
const walkerId = "described-walker";
const refusalDetail = "described refused on purpose";
const refusalFix = 'pass anything but "refuse"';

afterEach(() => {
  vi.restoreAllMocks();
});

/** One of the standard's declarations of its described test library, read by the standard itself. */
function declaration(file = "library.json"): LibraryDeclaration {
  const read = realStandard().readLibrary(readFileSync(join(fixtureDirectory, file), "utf8"));
  if (read.value === undefined) {
    throw new Error(`the standard refused ${file}: ${read.refusal?.detail}`);
  }
  return read.value;
}

function checkedWorld(): HostWorld {
  const standard = realStandard();
  return createHostWorld({}, { contractsReader: standard });
}

interface Loaded {
  readonly world: HostWorld;
  readonly library: LoadedLibrary;
  readonly mirror: BoundDefinition;
  readonly walker: BoundDefinition;
}

/** The described library loaded on a host given the standard's check, with both bound objects as a holder gets them. */
function loaded(): Loaded {
  const world = checkedWorld();
  const library = alive(world.host.loadLibrary(declaration(), describedLibraryPath));
  const handles = registerDirectory(world, pluginDirectory([plugin({ importName: "holder", services: { consumes: [mirrorId, walkerId] } })]));
  const context = alive(world.host.open(handles.registered.get("holder")!));
  return {
    world,
    library,
    mirror: context.services.get(context.service(mirrorId)) as BoundDefinition,
    walker: context.services.get(context.service(walkerId)) as BoundDefinition,
  };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("the call resolved");
}

async function cursorsReleased(mirror: BoundDefinition): Promise<bigint> {
  const counts = (await mirror.count_releases!()) as Record<string, number | bigint>;
  return BigInt(counts.cursors!);
}

function loadError(file: string, world: HostWorld = checkedWorld()): unknown {
  try {
    world.host.loadLibrary(declaration(file), describedLibraryPath);
  } catch (error) {
    return error;
  }
  throw new Error(`${file} loaded`);
}

describe("a library declaration read by the standard", () => {
  it("carries the function answering the library's text, and what the text describes in its lists", () => {
    const read = declaration();

    expect(read.describedBy).toBe("described_contracts");
    expect(read.services).toEqual([
      { id: mirrorId, revision: 1, functions: [] },
      { id: walkerId, revision: 1, functions: [] },
    ]);
    expect(read.contracts).toEqual([{ capability: "described.mirroring", revision: 1 }]);
    expect(read).not.toHaveProperty("madeAtRunTime");
  });

  it("carries the contracts a library makes at run time", () => {
    const wire = realStandard().readLibrary(readFileSync(join(fixtureDirectory, "..", "wire", "library.json"), "utf8"));

    expect(wire.value?.madeAtRunTime).toEqual([{ id: "wire.releasing", revision: 1 }]);
  });
});

describe("a described definition loaded through the host", () => {
  it("is served to a plugin as an object of one async method per operation, the releases left out", async () => {
    const world = checkedWorld();
    alive(world.host.loadLibrary(declaration(), describedLibraryPath));
    const handles = registerDirectory(
      world,
      pluginDirectory([
        plugin(
          { importName: "caller", services: { consumes: [mirrorId] } },
          `const mirror = context.services.get(context.service('${mirrorId}')); probe.methods = Object.keys(mirror); probe.found = await mirror.find({ key: 'alpha' });`,
        ),
      ]),
    );

    await activated(world.host, [...handles.registered.values()]);
    const reached = globalThis.weivelHostProbe as unknown as { methods: string[]; found: unknown };

    expect(reached.methods).toEqual(["reflect", "tree", "find", "measure", "negate", "halve", "invert", "swap_shade", "grow", "weigh", "count_releases", "outline"]);
    expect(reached.found).toBe("the first letter");
  });

  it("stands for the very struct its definition's function answered, and is frozen", () => {
    const { mirror, walker } = loaded();
    const binary = koffi.load(describedLibraryPath);
    const answeredBy = (symbol: string): bigint => koffi.address((binary.func(symbol, "void *", []) as () => object)());

    expect(koffi.address(boundDefinitionOf(mirror)!.pointer)).toBe(answeredBy("described_mirror_definition"));
    expect(koffi.address(boundDefinitionOf(walker)!.pointer)).toBe(answeredBy("described_walker_definition"));
    binary.unload();
    expect(Object.isFrozen(mirror)).toBe(true);
    expect(mirror.find!({ key: "alpha" })).toBeInstanceOf(Promise);
    expect(boundDefinitionOf({})).toBeUndefined();
  });

  it("builds its layouts and prototypes at the load alone, never on a call", async () => {
    const { mirror } = loaded();
    const struct = vi.spyOn(koffi, "struct");
    const proto = vi.spyOn(koffi, "proto");

    await mirror.reflect!({ sample: { label: "once", points: [{ label: "p", x: 1, y: 2 }] } });
    await mirror.grow!({ amount: 1 });

    expect(struct).not.toHaveBeenCalled();
    expect(proto).not.toHaveBeenCalled();
    koffi.proto("void", []);
    expect(proto).toHaveBeenCalledTimes(1);
  });
});

/** Every set of contracts a reader read, and whether each was released since. */
function recordingReader(change: Partial<LibraryContracts> = {}): ContractsReader & { readonly released: boolean[] } {
  const standard = realStandard();
  const released: boolean[] = [];
  return {
    released,
    checkDescription: (description) => standard.checkDescription(description),
    readContracts: (text) => {
      const answer = standard.readContracts(text);
      const contracts = answer.value;
      if (contracts === undefined) {
        return { ...answer, value: undefined };
      }
      const at = released.push(false) - 1;
      const recorded: LibraryContracts = {
        check: (declared) => contracts.check(declared),
        checkDefinitions: (declared, definitions) => contracts.checkDefinitions(declared, definitions),
        named: (id) => contracts.named(id),
        release: () => {
          released[at] = true;
          contracts.release();
        },
        ...change,
      };
      return { ...answer, value: recorded };
    },
  };
}

describe("loading a described library", () => {
  it.each([
    ["a text its reader refuses", { describedBy: "described_newer_contracts" }, "line 1"],
    ["a definition of another size than its text says", { describedBy: "described_swapped_contracts" }, "services[0]"],
    ["a declaration that says another revision", { contracts: [{ capability: "described.mirroring", revision: 9 }] }, "contracts[0].revision"],
  ])("refuses %s, naming where, and keeps nothing of it", (_case, change, where) => {
    const reader = recordingReader();
    const world = createHostWorld({}, { contractsReader: reader });

    expect(() => world.host.loadLibrary({ ...declaration(), ...change }, describedLibraryPath)).toThrow(`at \`${where}\``);
    expect(reader.released).not.toContain(false);
    expect(world.host.loadLibrary(declaration(), describedLibraryPath)).toBeDefined();
  });

  it("names a function the text names and the library does not export", () => {
    const missing = { ...declaration(), describedBy: "described_misnamed_contracts" };

    expect(() => checkedWorld().host.loadLibrary(missing, describedLibraryPath)).toThrow("does not export described_walker_defintion");
  });

  it("fails the load as out of memory, never as the caller's mistake, when the reader answers OUT_OF_MEMORY", () => {
    const empty = { status: Status.OutOfMemory, value: undefined, refusal: undefined };
    const world = createHostWorld({}, { contractsReader: { readContracts: () => empty, checkDescription: () => empty } });
    const error = loadError("library.json", world);

    expect(error).toBeInstanceOf(OutOfMemoryError);
    expect((error as Error).message).toBe("The reading of described ran out of memory.");
  });

  it("refuses a library that carries a text on a host given no reader", () => {
    const error = loadError("library.json", createHostWorld());

    expect((error as Error).message).toMatch(/carries its contracts in a text, and the host was given no contractsReader/);
  });

  it("refuses what a text describes in a declaration naming none, and a text that describes nothing", () => {
    const world = checkedWorld();
    const { describedBy, ...undescribed } = declaration();
    const undeclared = { importName: "described", version: "1.0.0", release: "gone", services: [{ id: "bytes", revision: 1, functions: [{ name: "a", symbol: "b", context: 0 }] }], describedBy: describedBy! };

    expect(() => world.host.loadLibrary(undescribed, describedLibraryPath)).toThrow("names no text that describes it");
    expect(() => world.host.loadLibrary(undeclared, describedLibraryPath)).toThrow("declares nothing it could describe");
  });

  it("keeps what it read while a holder keeps a definition of the unloaded library, and calls it to its end", async () => {
    const reader = recordingReader();
    const world = createHostWorld({}, { contractsReader: reader });
    const library = alive(world.host.loadLibrary(declaration(), describedLibraryPath));
    const handles = registerDirectory(world, pluginDirectory([plugin({ importName: "holder", services: { consumes: [mirrorId] } })]));
    const context = alive(world.host.open(handles.registered.get("holder")!));
    const revoked: RevokedPluginEvent[] = [];
    context.events.listen((event) => void (event.kind === "revoked" && revoked.push(event)));
    const mirror = context.services.get(context.service(mirrorId)) as BoundDefinition;

    library.unload();

    expect(await mirror.negate!({ number: 5 })).toBe(-5);
    expect(reader.released).toEqual([false]);
    revoked[0]!.release();
    expect(reader.released).toEqual([true]);
  });

  it("refuses every way to a description of a library that is closed", async () => {
    const { library, mirror, world } = loaded();
    const contract = library.contracts.get("described.mirroring")!;
    expect(contract.pointer).toBeDefined();

    await world.host.destroy();

    expect(() => contract.pointer).toThrow(LibraryUnloadedError);
    expect(contract.operations).toContain("negate");
    await expect(mirror.negate!({ number: 5 })).rejects.toBeInstanceOf(LibraryUnloadedError);
  });
});

describe("a call through a described definition", () => {
  it("answers a u64 beyond 2^53 as a bigint and one within it as a number, and takes either", async () => {
    const { mirror } = loaded();

    expect(await mirror.grow!({ amount: 9007199254740993n })).toBe(9007199254740994n);
    expect(await mirror.grow!({ amount: 41 })).toBe(42);
    expect(await mirror.grow!({ amount: 9007199254740990 })).toBe(9007199254740991);
    expect(await mirror.grow!({ amount: 9007199254740991 })).toBe(9007199254740992n);
    expect(await mirror.negate!({ number: -9223372036854775807n })).toBe(9223372036854775807n);
    expect(await mirror.negate!({ number: 5 })).toBe(-5);
  });

  it("rejects an integer a number cannot hold exactly, or one outside its kind, before the call", async () => {
    const { mirror } = loaded();

    expect(await rejection(mirror.grow!({ amount: 2 ** 53 }))).toBeInstanceOf(TypeError);
    expect(await rejection(mirror.grow!({ amount: -1 }))).toBeInstanceOf(TypeError);
    expect(await rejection(mirror.grow!({ amount: 2n ** 64n }))).toBeInstanceOf(TypeError);
    expect(await rejection(mirror.negate!({ number: 2n ** 63n }))).toBeInstanceOf(TypeError);
    expect(await rejection(mirror.invert!({ flags: 2 ** 32 }))).toBeInstanceOf(TypeError);
    expect(await rejection(mirror.invert!({ flags: 1.5 }))).toBeInstanceOf(TypeError);
    expect(await rejection(mirror.halve!({ number: "1" }))).toBeInstanceOf(TypeError);
  });

  it("fills a count itself, and refuses a caller writing one or naming an input the operation does not take", async () => {
    const { mirror } = loaded();

    expect(await mirror.measure!({ bytes: new Uint8Array([1, 2, 255]) })).toBe(258);
    expect(await rejection(mirror.measure!({ bytes: new Uint8Array([1]), length: 1 }))).toBeInstanceOf(TypeError);
    expect(await rejection(mirror.reflect!({ sample: { tag_count: 1 } }))).toBeInstanceOf(TypeError);
    expect(await rejection(mirror.reflect!({ sample: { size: 1 } }))).toBeInstanceOf(TypeError);
    expect(await rejection(mirror.find!({ key: "alpha", other: 1 }))).toBeInstanceOf(TypeError);
  });

  it("answers a struct as an object, a value tree as a native value, texts, bytes and arrays as JavaScript's own", async () => {
    const { mirror } = loaded();
    const sample = {
      label: "a",
      tags: ["x", null],
      bytes: new Uint8Array([0, 255]),
      numbers: [1, 4294967295],
      held: { list: [1, "two", null, false], ["__proto__"]: "kept as a key" },
    };

    const reflected = (await mirror.reflect!({ sample })) as { sample: Record<string, unknown> };
    const tree = await mirror.tree!({ sample: { label: "t", ratio: 0.5 } });

    expect(reflected.sample.label).toBe("a");
    expect(reflected.sample.tags).toEqual(["x", null]);
    expect(reflected.sample.bytes).toEqual(new Uint8Array([0, 255]));
    expect(reflected.sample.numbers).toEqual([1, 4294967295]);
    expect(reflected.sample.held).toEqual(sample.held);
    expect(Object.keys(reflected.sample.held as object)).toEqual(["list", "__proto__"]);
    expect(Object.keys(reflected.sample)).not.toContain("best");
    expect(Object.keys(reflected.sample)).not.toContain("size");
    expect(tree).toEqual({ label: "t", tags: [], ratio: 0.5, held: null });
    expect(await mirror.weigh!({ value: [1, { a: [true] }] })).toBe(5);
  });

  it("resolves NONE as none, and rejects a refusal with its detail and fix and any other status with none", async () => {
    const { mirror } = loaded();

    expect(await mirror.find!({ key: "beta" })).toBe(none);
    const refused = await rejection(mirror.find!({ key: "refuse" }));
    const malformed = await rejection(mirror.find!({}));

    expect(refused).toBeInstanceOf(DescribedCallError);
    expect(refused).toMatchObject({ operation: "find", status: 3, detail: refusalDetail, fix: refusalFix });
    expect(malformed).toMatchObject({ operation: "find", status: 2, detail: null, fix: null });
  });

  it("rejects a text holding a NUL, and a value no tree holds, before the call", async () => {
    const { mirror } = loaded();

    expect(await rejection(mirror.find!({ key: "al\u0000pha" }))).toBeInstanceOf(EmbeddedNulError);
    expect(await rejection(mirror.weigh!({ value: [undefined] }))).toBeInstanceOf(TypeError);
    expect(await rejection(mirror.weigh!({ value: Number.NaN }))).toBeInstanceOf(TypeError);
    expect(await rejection(mirror.weigh!({ value: new Date() }))).toBeInstanceOf(TypeError);
  });

  it("refuses a call once the binary has closed", async () => {
    const { world, library, mirror } = loaded();
    library.unload();
    await world.host.destroy();

    expect(await rejection(mirror.find!({ key: "alpha" }))).toBeInstanceOf(LibraryUnloadedError);
  });
});

describe("a handle a described operation answered", () => {
  it("is an object with release(), handed back as an input, and released once however often release() is called", async () => {
    const { mirror, walker } = loaded();
    const before = await cursorsReleased(mirror);

    const cursor = (await walker.open!({ label: "walk", start: 7 })) as DescribedHandle;
    expect(Object.keys(cursor)).toEqual(["release"]);
    expect(await walker.use!({ cursor })).toBe(7);
    expect(await walker.visit!({ visit: { cursor, skip: 1, steps: [2, 3] } })).toBe(13);
    cursor.release();
    cursor.release();

    expect(await cursorsReleased(mirror)).toBe(before + 1n);
    expect(await rejection(walker.use!({ cursor }))).toBeInstanceOf(TypeError);
    expect(await rejection(walker.use!({ cursor: {} }))).toBeInstanceOf(TypeError);
  });

  it("is released by the unload when its holder never released it, and not again afterwards", async () => {
    const { library, mirror, walker } = loaded();
    const before = await cursorsReleased(mirror);
    const cursor = (await walker.open!({ label: "walk", start: 1 })) as DescribedHandle;

    library.unload();
    const afterUnload = await cursorsReleased(mirror);
    cursor.release();

    expect(afterUnload).toBe(before + 1n);
    expect(await cursorsReleased(mirror)).toBe(afterUnload);
  });
});
