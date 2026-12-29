import koffi from "koffi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindDescribed, LibraryCalls } from "../../src/host/description/definition.ts";
import { HandleHoldings } from "../../src/host/description/handles.ts";
import { Status } from "../../src/core/index.ts";
import { DescribedKind, DescribedReturn, DescribedRole, descriptionStructs } from "../../src/host/description/layout.ts";
import type { DescribedParameter, Description } from "../../src/host/description/reader.ts";
import type { BlockingCalls, BoundDefinition, DescriptionCheck } from "../../src/host/index.ts";
import { standardBlockingCalls } from "../../src/program/wire/blocking.ts";
import { lentDeskOf } from "../library/waits.ts";
import { realStandard } from "../real-standard.ts";
import { describedDescription, describedLibraryPath } from "./world.ts";

const pointerSize = koffi.sizeof("void *");
const lendPrototype = koffi.proto("int", ["void *", "void *"]);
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

function member(name: string, offset: number, kind: number, type: string | null = null) {
  return { name, offset, size: kind === DescribedKind.U32 ? 4 : pointerSize, kind, element: 0, type, count: null, release: null };
}

/**
 * A lender whose `lend` answers a loan carrying a definition known only when it is answered, described by the
 * DESCRIPTION member beside it, as a scope answers its further services.
 */
function lenderDescription(): Description {
  const loan = parameter("loan", DescribedKind.Pointer, DescribedRole.Answer, DescribedKind.Struct, "loan");
  return {
    definition: "lender",
    revision: 0,
    types: [
      {
        name: "lender",
        size: 4 * pointerSize,
        firstShape: 4 * pointerSize,
        members: [member("size", 0, DescribedKind.U32), member("context", pointerSize, DescribedKind.Context)],
      },
      {
        name: "loan",
        size: 3 * pointerSize,
        firstShape: 3 * pointerSize,
        members: [
          member("size", 0, DescribedKind.U32),
          member("walker_description", pointerSize, DescribedKind.Description),
          member("walker", 2 * pointerSize, DescribedKind.DescribedDefinition, "walker_description"),
        ],
      },
    ],
    enums: [],
    operations: [
      {
        name: "lend",
        offset: 2 * pointerSize,
        returns: DescribedReturn.Status,
        parameters: [parameter("context", DescribedKind.Context, DescribedRole.Input), { ...loan, release: "release_loan" }],
      },
      { name: "release_loan", offset: 3 * pointerSize, returns: DescribedReturn.Nothing, parameters: [parameter("context", DescribedKind.Context, DescribedRole.Input), loan] },
    ],
    blocking: [],
    borrowing: [],
    definitions: [],
  };
}

interface Lending {
  /** The walker's struct, the mirror's, the waits library's desk, or null to lend none. */
  readonly definition?: "walker" | "mirror" | "desk" | null;
  /** The walker's description, the mirror's, a fresh copy of the walker's or the desk's per loan, one the check refuses, or null to lend none. */
  readonly description?: "walker" | "mirror" | "copied" | "malformed" | null;
  readonly blockingCalls?: BlockingCalls;
  /** Where the lender records what it does; a list of its own when absent. */
  readonly events?: string[];
}

interface Lender {
  readonly lender: BoundDefinition;
  readonly events: string[];
  readonly checked: object[];
}

function symbolOf(binary: koffi.IKoffiLib, name: string): object {
  return (binary.func(name, "void *", []) as () => object)();
}

/** A copy of `description`, at an address of its own, with `changed` in place of its fields. */
function copyOf(description: object, changed: Record<string, unknown> = {}): object {
  const type = descriptionStructs.weivel_standard_description;
  const fields = koffi.decode(description, type) as Record<string, unknown>;
  const copy = koffi.alloc(type, 1) as object;
  blocks.push(copy);
  koffi.encode(copy, type, { ...fields, ...changed });
  return copy;
}

/** Frees the copy at `copied`, as a lender does once the answer it lent it with is released. */
function freeCopy(copied: object): void {
  const address = koffi.address(copied);
  const [copy] = blocks.splice(
    blocks.findIndex((block) => koffi.address(block) === address),
    1,
  );
  koffi.free(copy!);
}

/** A copy of `description` whose `definition` names a struct it does not hold, which the check refuses. */
function malformedCopyOf(description: object): object {
  return copyOf(description, { definition: "described_unheld" });
}

function lenderOf(lending: Lending = {}, withCheck = true): Lender {
  const binary = koffi.load(describedLibraryPath);
  binaries.push(binary);
  const walker = symbolOf(binary, "described_walker_definition");
  const walkerDescription = describedDescription("described-walker");
  const desk = lending.definition === "desk" ? lentDeskOf(realStandard()) : undefined;
  const lentDefinition = lending.definition === null ? null : lending.definition === "mirror" ? symbolOf(binary, "described_mirror_definition") : (desk?.definition ?? walker);
  const lentDescriptions = {
    walker: () => walkerDescription,
    mirror: () => describedDescription("described-mirror"),
    copied: () => copyOf(desk?.description ?? walkerDescription),
    malformed: () => malformedCopyOf(walkerDescription),
  };
  const describe = (): object | null => (lending.description === null ? null : lentDescriptions[lending.description ?? "walker"]());
  const lentDescription = describe();
  const events = lending.events ?? [];
  const lend = koffi.register((_context: unknown, loan: object) => {
    koffi.encode(loan, pointerSize, "void *", lending.description === "copied" ? describe() : lentDescription);
    koffi.encode(loan, 2 * pointerSize, "void *", lentDefinition);
    events.push("lent");
    return 0;
  }, koffi.pointer(lendPrototype));
  const releaseLoan = koffi.register((_context: unknown, loan: object) => {
    if (lending.description === "copied") {
      freeCopy(koffi.decode(loan, pointerSize, "void *") as object);
    }
    events.push("loan released");
  }, koffi.pointer(releasePrototype));
  registered.push(lend, releaseLoan);
  const block = koffi.alloc("uint8_t", 4 * pointerSize) as object;
  blocks.push(block);
  koffi.encode(block, 0, "uint8_t", new Uint8Array(4 * pointerSize), 4 * pointerSize);
  koffi.encode(block, 0, "uint32_t", 4 * pointerSize);
  koffi.encode(block, 2 * pointerSize, "void *", lend);
  koffi.encode(block, 3 * pointerSize, "void *", releaseLoan);
  const standard = realStandard();
  const checked: object[] = [];
  const check: DescriptionCheck = (description) => {
    checked.push(description);
    return standard.checkDescription(description);
  };
  const lender = bindDescribed({
    definition: { library: "lender", pointer: block },
    description: lenderDescription(),
    holdings: new HandleHoldings(),
    isOpen: () => true,
    ...(withCheck ? { check } : {}),
    ...(lending.blockingCalls === undefined ? {} : { libraryCalls: new LibraryCalls(lending.blockingCalls) }),
  });
  return { lender, events, checked };
}

interface Loan {
  readonly walker?: BoundDefinition;
  release(): void;
}

describe("a definition described by the description beside it", () => {
  it("binds through that description when it is read, reaching the very definition its provider answered", async () => {
    const { lender, checked } = lenderOf();
    const loan = (await lender.lend!()) as Loan;

    expect(checked).toEqual([]);
    expect(await loan.walker!.wait!({ ticks: 7 })).toBe(7);
    expect(checked).toHaveLength(1);
    loan.release();
  });

  it("binds once, however often it is read", async () => {
    const { lender, checked } = lenderOf();
    const loan = (await lender.lend!()) as Loan;

    expect(loan.walker).toBe(loan.walker);
    expect(checked).toHaveLength(1);
    expect(Object.isFrozen(loan.walker)).toBe(true);
    loan.release();
  });

  it("answers the definition by its name, never the description beside it, and lists neither", async () => {
    const { lender } = lenderOf();
    const loan = (await lender.lend!()) as Loan;

    expect("walker" in loan).toBe(true);
    expect("walker_description" in loan).toBe(false);
    expect(Object.keys(loan)).toEqual([]);
    loan.release();
  });

  it("is neither bound nor refused by a spread or a JSON of its answer", async () => {
    const { lender, checked } = lenderOf({ description: "malformed" });
    const loan = (await lender.lend!()) as Loan;

    expect({ ...loan }).toEqual({});
    expect(JSON.stringify(loan)).toBe("{}");
    expect(checked).toEqual([]);
    loan.release();
  });

  it("is refused when it is read, never while its answer is, when the check refuses its description", async () => {
    const { lender, events } = lenderOf({ description: "malformed" });
    const loan = (await lender.lend!()) as Loan;

    expect(() => loan.walker).toThrow(
      expect.objectContaining({ operation: "lend", status: Status.OutcomeUnknown, detail: expect.stringMatching(/refused by the check/) }),
    );
    loan.release();
    expect(events).toEqual(["lent", "loan released"]);
  });

  it("is refused when it is read with no description beside it", async () => {
    const { lender } = lenderOf({ description: null });
    const loan = (await lender.lend!()) as Loan;

    expect(() => loan.walker).toThrow(/no description/);
    loan.release();
  });

  it("is refused when it is read by a binding given no check", async () => {
    const { lender } = lenderOf({}, false);
    const loan = (await lender.lend!()) as Loan;

    expect(() => loan.walker).toThrow(/nothing to check it with/);
    loan.release();
  });

  it("is left out of an answer freed at once, as one carrying no definition is, when its provider answered none", async () => {
    const { lender, checked, events } = lenderOf({ definition: null, description: "malformed" });
    const loan = (await lender.lend!()) as Loan;

    expect("walker" in loan).toBe(false);
    expect(loan.release).toBeUndefined();
    expect(checked).toEqual([]);
    expect(events).toEqual(["lent", "loan released"]);
  });
});

describe("definitions described beside them by one description", () => {
  it("are bound through one binding, so reading many makes no new koffi type after the first", async () => {
    const { lender } = lenderOf();
    const first = (await lender.lend!()) as Loan;
    void first.walker;
    first.release();
    const structs = vi.spyOn(koffi, "struct");
    const prototypes = vi.spyOn(koffi, "proto");

    for (let read = 0; read < 50; read += 1) {
      const loan = (await lender.lend!()) as Loan;
      expect(await loan.walker!.wait!({ ticks: read })).toBe(read);
      loan.release();
    }

    expect(structs).not.toHaveBeenCalled();
    expect(prototypes).not.toHaveBeenCalled();
    structs.mockRestore();
    prototypes.mockRestore();
  });
});

describe("what is handed to a definition described beside it, where there is a pool", () => {
  it("is heard through one C definition of the lender's library, however many answers carry the definition", async () => {
    const pool = standardBlockingCalls(realStandard())!;
    const made = vi.spyOn(pool, "makeDefinition");
    const { lender } = lenderOf({ definition: "desk", description: "copied", blockingCalls: pool });
    const heard: number[] = [];
    const told = { hear: ({ value }: { value: number }) => void heard.push(value) };
    const answers = 50;

    for (let answer = 0; answer < answers; answer += 1) {
      const loan = (await lender.lend!()) as Loan;
      await loan.walker!.tell!({ told, times: 1 });
      loan.release();
    }

    expect(heard).toHaveLength(answers);
    expect(made).toHaveBeenCalledTimes(1);
  });
});

/** The standard's pool, recording the address of each description it prepares the calls of and the calls it releases. */
function recordedPool(events: string[] = []): { blockingCalls: BlockingCalls; prepared: { description: bigint; calls: bigint }[]; released: bigint[] } {
  const pool = standardBlockingCalls(realStandard())!;
  const prepared: { description: bigint; calls: bigint }[] = [];
  const released: bigint[] = [];
  const blockingCalls: BlockingCalls = {
    prepare: (description) => {
      const calls = pool.prepare(description);
      prepared.push({ description: koffi.address(description), calls: calls! });
      return calls;
    },
    begin: () => pool.begin(),
    makeDefinition: (description) => pool.makeDefinition(description),
    release: (calls) => {
      released.push(calls);
      events.push("calls released");
      pool.release(calls);
    },
  };
  return { blockingCalls, prepared, released };
}

describe("a blocking operation of a definition described beside it, on the standard's pool", () => {
  it("is prepared from the description of its own answer, never from an earlier answer's that may be gone", async () => {
    const { blockingCalls, prepared } = recordedPool();
    const { lender, checked } = lenderOf({ description: "copied", blockingCalls });
    const loans: Loan[] = [];

    for (let read = 0; read < 3; read += 1) {
      const loan = (await lender.lend!()) as Loan;
      loans.push(loan);
      expect(await loan.walker!.wait!({ ticks: read })).toBe(read);
    }

    expect(new Set(prepared.map(({ description }) => description)).size).toBe(3);
    expect(prepared.map(({ description }) => description)).toEqual(checked.map((description) => koffi.address(description)));
    loans.forEach((loan) => loan.release());
  });

  it("is prepared at its first call alone, and its calls are freed once the running one returned, before the answer is", async () => {
    const order: string[] = [];
    const { blockingCalls, prepared, released } = recordedPool(order);
    const { lender } = lenderOf({ blockingCalls, events: order });
    const loan = (await lender.lend!()) as Loan;
    const walker = loan.walker!;
    expect(prepared).toEqual([]);

    const first = walker.wait!({ ticks: 20 });
    const second = walker.wait!({ ticks: 30 });
    loan.release();
    expect(released).toEqual([]);
    expect(await Promise.all([first, second])).toEqual([20, 30]);

    expect(prepared).toHaveLength(1);
    expect(released).toEqual([prepared[0]!.calls]);
    expect(order).toEqual(["lent", "calls released", "loan released"]);
  });

  it("keeps its answer until it returned when reading its input releases that answer", async () => {
    const order: string[] = [];
    const { blockingCalls } = recordedPool(order);
    const { lender } = lenderOf({ blockingCalls, events: order });
    const whileReading = (await lender.lend!()) as Loan;
    const whileListing = (await lender.lend!()) as Loan;
    const releasedByAGetter = {
      get ticks() {
        whileReading.release();
        return 4;
      },
    };
    const releasedByItsKeys = new Proxy({ ticks: 5 }, {
      ownKeys: (target) => {
        whileListing.release();
        return Reflect.ownKeys(target);
      },
    });

    expect(await whileReading.walker!.wait!(releasedByAGetter)).toBe(4);
    expect(await whileListing.walker!.wait!(releasedByItsKeys)).toBe(5);

    expect(order).toEqual(["lent", "lent", "calls released", "loan released", "calls released", "loan released"]);
  });

  it("is released though freeing its calls fails", async () => {
    const order: string[] = [];
    const { blockingCalls } = recordedPool(order);
    const failing: BlockingCalls = {
      ...blockingCalls,
      release: () => {
        throw new Error("the calls could not be freed");
      },
    };
    const { lender } = lenderOf({ blockingCalls: failing, events: order });
    const loan = (await lender.lend!()) as Loan;
    await loan.walker!.wait!({ ticks: 1 });

    expect(() => loan.release()).toThrow("the calls could not be freed");
    expect(order).toEqual(["lent", "loan released"]);
  });
});

describe("definitions described beside them by two descriptions", () => {
  it("are each bound through their own", async () => {
    const walking = (await lenderOf().lender.lend!()) as Loan;
    const mirroring = (await lenderOf({ definition: "mirror", description: "mirror" }).lender.lend!()) as Loan;

    expect(Object.getOwnPropertyNames(walking.walker)).toContain("wait");
    expect(Object.getOwnPropertyNames(mirroring.walker)).toContain("count_releases");
    expect(Object.getOwnPropertyNames(mirroring.walker)).not.toContain("wait");
    walking.release();
    mirroring.release();
  });
});

describe("a description holding a definition described beside it", () => {
  it("is refused at the bind when that definition names no description member beside it", () => {
    const description = lenderDescription();
    const loan = description.types[1]!;
    const misnamed = { ...loan, members: loan.members.map((each) => (each.name === "walker" ? { ...each, type: "size" } : each)) };
    const block = koffi.alloc("uint8_t", 4 * pointerSize) as object;
    blocks.push(block);
    koffi.encode(block, 0, "uint32_t", 4 * pointerSize);

    expect(() =>
      bindDescribed({
        definition: { library: "lender", pointer: block },
        description: { ...description, types: [description.types[0]!, misnamed] },
        holdings: new HandleHoldings(),
        isOpen: () => true,
      }),
    ).toThrow(/loan.walker is described by size, which is no description beside it/);
  });
});

describe("an answer carrying a definition described beside it", () => {
  it("is kept until its release, and released at once when nothing was read from it", async () => {
    const { lender, events } = lenderOf();
    const loan = (await lender.lend!()) as Loan;

    expect(events).toEqual(["lent"]);
    loan.release();
    expect(events).toEqual(["lent", "loan released"]);
  });

  it("ends the definition read from it at its release, refusing every later call", async () => {
    const { lender, events } = lenderOf();
    const loan = (await lender.lend!()) as Loan;
    const walker = loan.walker!;

    loan.release();

    expect(events).toEqual(["lent", "loan released"]);
    await expect(walker.wait!({ ticks: 1 })).rejects.toBeInstanceOf(TypeError);
  });

  it("binds no definition first read once it is released", async () => {
    const { lender, checked } = lenderOf();
    const loan = (await lender.lend!()) as Loan;

    loan.release();

    expect(() => loan.walker).toThrow(/released/);
    expect(checked).toEqual([]);
  });

  it("lets a running blocking call on the definition read from it answer before the answer is released", async () => {
    const { lender, events } = lenderOf();
    const loan = (await lender.lend!()) as Loan;
    const running = loan.walker!.wait!({ ticks: 3 });

    loan.release();

    expect(events).toEqual(["lent"]);
    expect(await running).toBe(3);
    await vi.waitFor(() => expect(events).toEqual(["lent", "loan released"]));
  });
});
