import koffi from "koffi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Status } from "../../src/core/index.ts";
import { none } from "../../src/host/index.ts";
import { standardBlockingCalls } from "../../src/program/wire/blocking.ts";
import { deskOf, Waits, type Ear } from "../library/waits.ts";
import { realStandard } from "../real-standard.ts";

const refused = { status: Status.Refused };
/** Far more than any definition handed in is told before it lets go of itself. */
const againAndAgain = 1e9;

const ending: (() => void)[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  ending.splice(0).reverse().forEach((end) => end());
});

function opened() {
  const waits = new Waits();
  const standard = realStandard();
  const pool = standardBlockingCalls(standard)!;
  const made = vi.spyOn(pool, "makeDefinition");
  const bound = deskOf(standard, pool);
  ending.push(() => {
    waits.openGate();
    bound.library.unload();
    pool.close();
  });
  return { ...bound, waits, pool, made };
}

/** An ear, and all it heard. */
function listening(): { readonly told: Ear; readonly heard: number[] } {
  const heard: number[] = [];
  return { told: { hear: ({ value }) => void heard.push(value) }, heard };
}

/** Keeps this thread, and so its event loop, busy. */
function holdTheLoop(milliseconds: number): void {
  const until = performance.now() + milliseconds;
  while (performance.now() < until);
}

describe("a definition handed to a library of a host with the standard's pool", () => {
  it("is told by a call on the pool", async () => {
    const { desk, pool } = opened();
    const begun = vi.spyOn(pool, "begin");
    const { told, heard } = listening();

    await desk.tell({ told, times: 5 });

    expect(heard).toEqual([0, 1, 2, 3, 4]);
    expect(begun).toHaveBeenCalledTimes(1);
  });

  it("is told by later calls, on the pool, on the loop's own thread and on one of the library's", async () => {
    const { desk, waits } = opened();
    const { told, heard } = listening();
    await desk.keep({ told });

    await desk.ring({ times: 2 });
    await desk.ring_here({ times: 3 });
    await desk.ring_alone({ times: 1 });
    waits.openGate();
    await vi.waitFor(() => expect(waits.counts.rungAlone).toBe(1));

    expect(heard).toEqual([0, 1, 0, 1, 2, 0]);
    expect(waits.counts.refusedAlone).toBe(0);
  });

  it("is told on the loop's own thread from inside a call of it", async () => {
    const { desk } = opened();
    const heard: number[] = [];
    let isNested = false;
    await desk.keep({
      told: {
        hear: ({ value }) => {
          heard.push(value);
          if (!isNested) {
            isNested = true;
            void desk.ring_here({ times: 2 });
          }
        },
      },
    });

    await desk.ring_here({ times: 1 });

    expect(heard).toEqual([0, 0, 1]);
  });

  it("answers REFUSED for a function that throws, on whichever thread", async () => {
    const { desk } = opened();
    const told: Ear = {
      hear: () => {
        throw new Error("the ear gives up");
      },
    };
    await desk.keep({ told });

    await expect(desk.tell({ told, times: 1 })).rejects.toMatchObject(refused);
    await expect(desk.ring({ times: 1 })).rejects.toMatchObject(refused);
    await expect(desk.ring_here({ times: 1 })).rejects.toMatchObject(refused);
  });

  it("may be released while a call on the pool tells it, from inside its own function", async () => {
    const { desk, waits } = opened();
    let heard = 0;
    const kept = await desk.keep({
      told: {
        hear: () => {
          heard += 1;
          if (heard === 3) {
            kept.release();
          }
        },
      },
    });

    expect(await desk.ring({ times: againAndAgain })).toBe(none);

    expect(heard).toBe(3);
    expect(waits.counts.linesReleased).toBe(1);
  });

  it("answers REFUSED to a provider that was only lent it and calls it after its call", async () => {
    const { desk } = opened();
    const { told, heard } = listening();
    await desk.overhear({ told });

    await expect(desk.ring({ times: 1 })).rejects.toMatchObject(refused);
    await expect(desk.ring_here({ times: 1 })).rejects.toMatchObject(refused);

    expect(heard).toEqual([]);
  });

  it("is reached by such a provider once its functions were lent again, with inputs of the same shape", async () => {
    const { desk } = opened();
    const { told, heard } = listening();
    await desk.overhear({ told });
    const heardAfter: number[] = [];
    let isRung = false;
    const hear = ({ value }: { value: number }): void => {
      heardAfter.push(value);
      if (!isRung) {
        isRung = true;
        void desk.ring_here({ times: 2 });
      }
    };

    await desk.tell({ told: { hear }, times: 1 });

    expect(heard).toEqual([]);
    expect(heardAfter).toEqual([0, 0, 1]);
  });

  it("keeps a call that waited for the event loop from whoever it was lent to meanwhile", async () => {
    const { desk, waits, made } = opened();
    const first = listening();
    const second = listening();
    const kept = await desk.keep({ told: first.told });
    await desk.ring_alone({ times: 1 });
    await waits.waiting(1);

    waits.openGate();
    holdTheLoop(200);
    kept.release();
    const keptAgain = desk.keep({ told: second.told });
    await waits.rungAlone(1);
    await keptAgain;

    expect(made).toHaveBeenCalledTimes(1);
    expect(waits.counts.refusedAlone).toBe(1);
    expect([...first.heard, ...second.heard]).toEqual([]);
  });

  it("may unload its library from inside a call of it on the loop's own thread", async () => {
    const { desk, library, unmapped } = opened();
    const unmappedInside: number[] = [];
    await desk.keep({
      told: {
        hear: () => {
          library.unload();
          unmappedInside.push(unmapped.length);
        },
      },
    });

    await expect(desk.ring_here({ times: againAndAgain })).resolves.toBe(none);

    expect(unmappedInside).toEqual([0]);
    expect(unmapped).toHaveLength(1);
  });

  it("refuses the calls of the library's own threads that wait as it is unloaded", async () => {
    const { desk, library, waits } = opened();
    const { told, heard } = listening();
    const threads = 4;
    await desk.keep({ told });
    for (let thread = 0; thread < threads; thread++) {
      await desk.ring_alone({ times: 1 });
    }
    await waits.waiting(threads);

    waits.openGate();
    holdTheLoop(200);
    library.unload();
    holdTheLoop(200);

    expect(waits.counts.refusedAlone).toBe(threads);
    expect(heard).toEqual([]);
  });

  it("is made of as many C definitions as are held at once", async () => {
    const { desk, made } = opened();
    const registrations = vi.spyOn(koffi, "register");
    const { told, heard } = listening();
    const rounds = 100;
    for (let round = 0; round < rounds; round++) {
      const kept = await desk.keep({ told });
      await desk.tell({ told, times: 1 });
      kept.release();
    }

    expect(heard).toHaveLength(rounds);
    expect(made).toHaveBeenCalledTimes(2);
    expect(registrations.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("still answers REFUSED once its library was unloaded, and never reaches what another library is lent", async () => {
    const { desk, library, pool } = opened();
    const { told, heard } = listening();
    await desk.overhear({ told });
    library.unload();
    const other = deskOf(realStandard(), pool);
    ending.push(() => other.library.unload());
    const outcomes: unknown[] = [];
    const heardByTheOther: number[] = [];
    const hear = ({ value }: { value: number }): void => {
      heardByTheOther.push(value);
      void other.desk.ring_here({ times: 1 }).catch((error: unknown) => outcomes.push(error));
    };

    await other.desk.tell({ told: { hear }, times: 1 });
    await expect(other.desk.ring({ times: 1 })).rejects.toMatchObject(refused);

    expect(outcomes).toMatchObject([refused]);
    expect(heardByTheOther).toEqual([0]);
    expect(heard).toEqual([]);
  });
});
