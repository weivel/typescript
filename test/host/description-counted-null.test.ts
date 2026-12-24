import koffi from "koffi";
import { afterEach, describe, expect, it } from "vitest";
import { bindDescribed } from "../../src/host/description/definition.ts";
import { HandleHoldings } from "../../src/host/description/handles.ts";
import { DescribedKind, DescribedReturn, DescribedRole } from "../../src/host/description/layout.ts";
import type { DescribedMember, DescribedParameter, Description } from "../../src/host/description/reader.ts";
import type { BoundDefinition } from "../../src/host/index.ts";
import { describedLibraryPath } from "./world.ts";

const pointerSize = koffi.sizeof("void *");
const sizeSize = koffi.sizeof("size_t");
const answerPrototype = koffi.proto("int", ["void *", "void *"]);
const releasePrototype = koffi.proto("void", ["void *", "void *"]);
const binaries: koffi.IKoffiLib[] = [];
const registered: koffi.IKoffiRegisteredCallback[] = [];
const blocks: object[] = [];

afterEach(() => {
  registered.splice(0).forEach((callback) => koffi.unregister(callback));
  blocks.splice(0).forEach((block) => koffi.free(block));
  binaries.splice(0).forEach((binary) => binary.unload());
});

function parameter(name: string, kind: number, role: number, element: number = DescribedKind.None, type: string | null = null): DescribedParameter {
  return { name, kind, role, element, type, count: null, release: null };
}

function member(name: string, offset: number, size: number, kind: number, element = 0, count: string | null = null): DescribedMember {
  return { name, offset, size, kind, element, type: null, count, release: null };
}

/** What `items` is: an ARRAY of U32, TEXTS or BYTES, each counted by `item_count`. */
interface CountedKind {
  readonly kind: number;
  readonly element: number;
  /** What a NULL `items` beside a count of 0 reads as. */
  readonly empty: unknown;
}

const countedKinds: Readonly<Record<string, CountedKind>> = {
  array: { kind: DescribedKind.Array, element: DescribedKind.U32, empty: [] },
  texts: { kind: DescribedKind.Texts, element: DescribedKind.None, empty: [] },
  bytes: { kind: DescribedKind.Bytes, element: DescribedKind.None, empty: new Uint8Array(0) },
};

/** A lister whose `list` answers a struct holding `items` of `counted`'s kind, counted by `item_count`. */
function listerDescription(counted: CountedKind): Description {
  const listed = parameter("listed", DescribedKind.Pointer, DescribedRole.Answer, DescribedKind.Struct, "listed");
  return {
    definition: "lister",
    revision: 0,
    types: [
      {
        name: "lister",
        size: 4 * pointerSize,
        firstShape: 4 * pointerSize,
        members: [member("size", 0, 4, DescribedKind.U32), member("context", pointerSize, pointerSize, DescribedKind.Context)],
      },
      {
        name: "listed",
        size: 2 * pointerSize + sizeSize,
        firstShape: 2 * pointerSize + sizeSize,
        members: [
          member("size", 0, 4, DescribedKind.U32),
          member("items", pointerSize, pointerSize, counted.kind, counted.element, "item_count"),
          member("item_count", 2 * pointerSize, sizeSize, DescribedKind.Size),
        ],
      },
    ],
    enums: [],
    operations: [
      {
        name: "list",
        offset: 2 * pointerSize,
        returns: DescribedReturn.Status,
        parameters: [parameter("context", DescribedKind.Context, DescribedRole.Input), { ...listed, release: "release_listed" }],
      },
      { name: "release_listed", offset: 3 * pointerSize, returns: DescribedReturn.Nothing, parameters: [parameter("context", DescribedKind.Context, DescribedRole.Input), listed] },
    ],
    blocking: [],
    borrowing: [],
    definitions: [],
  };
}

/**
 * A lister answering its items as NULL beside a count of `count`, recording each release of what it answered.
 *
 * @implNote A library is held loaded while it runs, as every binding test holds one: on Windows, koffi called back
 * into JavaScript with none loaded crashed the worker.
 */
function listerAnsweringNullBeside(count: number, counted: CountedKind): { lister: BoundDefinition; events: string[] } {
  binaries.push(koffi.load(describedLibraryPath));
  const events: string[] = [];
  const list = koffi.register((_context: unknown, listed: object) => {
    koffi.encode(listed, pointerSize, "void *", null);
    koffi.encode(listed, 2 * pointerSize, "size_t", count);
    return 0;
  }, koffi.pointer(answerPrototype));
  const release = koffi.register(() => {
    events.push("released");
  }, koffi.pointer(releasePrototype));
  registered.push(list, release);
  const block = koffi.alloc("uint8_t", 4 * pointerSize) as object;
  blocks.push(block);
  koffi.encode(block, 0, "uint8_t", new Uint8Array(4 * pointerSize), 4 * pointerSize);
  koffi.encode(block, 0, "uint32_t", 4 * pointerSize);
  koffi.encode(block, 2 * pointerSize, "void *", list);
  koffi.encode(block, 3 * pointerSize, "void *", release);
  const lister = bindDescribed({ definition: { library: "lister", pointer: block }, description: listerDescription(counted), holdings: new HandleHoldings(), isOpen: () => true });
  return { lister, events };
}

describe.each(Object.keys(countedKinds))("a counted %s its provider answered as NULL", (name) => {
  const counted = countedKinds[name]!;

  it("reads as empty beside a count of 0", async () => {
    const { lister, events } = listerAnsweringNullBeside(0, counted);

    expect(await lister.list!()).toEqual({ items: counted.empty });
    expect(events).toEqual(["released"]);
  });

  it("refuses the answer, released again, beside a count above 0", async () => {
    const { lister, events } = listerAnsweringNullBeside(2, counted);

    await expect(lister.list!()).rejects.toThrow(/answered items as NULL beside a count of 2/);
    expect(events).toEqual(["released"]);
  });
});
