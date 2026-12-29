import { readFile } from "node:fs/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DescribedHandle } from "../../src/host/index.ts";
import { standardBlockingCalls, type PooledCalls } from "../../src/program/wire/blocking.ts";
import { deskOf, declarationOf, readingOf, Waits, waitsLibraryPath, type BoundDesk, type Desk } from "../library/waits.ts";
import { realStandard } from "../real-standard.ts";
import { alive, createHostWorld } from "./world.ts";

const callsBeyondEveryWorker = 40;
/** As many as a program holds open at once that keeps a stream per call. */
const manyLines = 256;
const untouched = { changed: 0, releasedUnderCall: 0 };

const ending: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const end of ending.splice(0).reverse()) {
    await end();
  }
});

interface Opened extends BoundDesk {
  readonly waits: Waits;
  readonly pool: PooledCalls | undefined;
  /** Has the test's end wait for `call`, whatever becomes of it. */
  readonly made: <Answer>(call: Promise<Answer>) => Promise<Answer>;
}

type Route = "the standard's pool" | "koffi's worker";

function opened(route: Route = "the standard's pool"): Opened {
  const waits = new Waits();
  const standard = realStandard();
  const pool = route === "the standard's pool" ? standardBlockingCalls(standard) : undefined;
  const calls: Promise<unknown>[] = [];
  const bound = deskOf(standard, pool);
  ending.push(async () => {
    waits.openGate();
    await Promise.allSettled(calls);
    bound.library.unload();
    pool?.close();
  });
  return {
    ...bound,
    waits,
    pool,
    made: (call) => {
      calls.push(call);
      return call;
    },
  };
}

function readings(desk: Desk, made: Opened["made"], count: number): Promise<{ readonly before: number; readonly after: number }>[] {
  return Array.from({ length: count }, (_, seed) => made(desk.read(readingOf(seed))));
}

const collect: () => void = (() => {
  const bun = (globalThis as { Bun?: { gc(force: boolean): void } }).Bun;
  if (bun !== undefined) {
    return () => bun.gc(true);
  }
  setFlagsFromString("--expose_gc");
  return runInNewContext("gc") as () => void;
})();

/** Collects what nobody holds, and takes and gives back memory of the sizes a call's own has, over what was freed. */
async function churnMemory(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) {
    collect();
    Array.from({ length: 200 }, (_, index) => new Uint8Array(16 + ((index * 37) % 700)).fill(0xa5));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("blocking calls that point at structs, texts and counted numbers", () => {
  it("all wait at once on the standard's pool, and hold up no file read beside them", async () => {
    const { desk, waits, made } = opened();
    const calls = readings(desk, made, callsBeyondEveryWorker);
    await waits.waiting(callsBeyondEveryWorker);

    expect((await readFile(waitsLibraryPath)).length).toBeGreaterThan(0);

    expect(waits.counts.waiting).toBe(callsBeyondEveryWorker);
    waits.openGate();
    const answers = await Promise.all(calls);
    expect(answers.filter(({ before, after }) => before !== after)).toEqual([]);
    expect(new Set(answers.map(({ before }) => before)).size).toBe(callsBeyondEveryWorker);
  });

  it("read the same on either route", async () => {
    const pooled = opened("the standard's pool");
    pooled.waits.openGate();
    const throughPool = await pooled.made(pooled.desk.read(readingOf(3)));
    const worker = opened("koffi's worker");
    worker.waits.openGate();

    expect(await worker.made(worker.desk.read(readingOf(3)))).toEqual(throughPool);
  });

  it("tell a definition handed in from koffi's worker, though there is a pool", async () => {
    const { desk, made, pool } = opened();
    const begun = vi.spyOn(pool!, "begin");
    const heard: number[] = [];

    await made(desk.tell({ told: { hear: ({ value }) => void heard.push(value) }, times: 5 }));

    expect(heard).toEqual([0, 1, 2, 3, 4]);
    expect(begun).not.toHaveBeenCalled();
  });
});

describe.each<Route>(["the standard's pool", "koffi's worker"])("what a blocking call on %s points at", (route) => {
  it("stays as it was though the caller changes what it handed in", async () => {
    const { desk, waits, made } = opened(route);
    const reading = readingOf(1);
    const call = made(desk.read(reading));
    await waits.waiting(1);

    reading.note.bytes!.fill(0);

    waits.openGate();
    await call;
    expect(waits.counts).toMatchObject({ returned: 1, ...untouched });
  });

  it("stays alive under the garbage collector once the caller gave the call up", async () => {
    const { desk, waits } = opened(route);
    const aborting = new AbortController();
    const givenUp = new Promise((_, reject) => aborting.signal.addEventListener("abort", () => reject(new Error("given up"))));
    const raced = Promise.race([desk.read(readingOf(2)), givenUp]);
    await waits.waiting(1);
    aborting.abort();
    await expect(raced).rejects.toThrow("given up");

    await churnMemory();

    waits.openGate();
    await waits.returned(1);
    expect(waits.counts).toMatchObject(untouched);
  });

  it("stays alive when its library is unloaded and its pool closed, and the call still answers", async () => {
    const { desk, waits, made, library, pool, unmapped } = opened(route);
    const call = made(desk.read(readingOf(4)));
    await waits.waiting(1);

    library.unload();
    pool?.close();
    await churnMemory();

    expect(unmapped).toEqual([]);
    waits.openGate();
    const { before, after } = await call;
    expect(after).toBe(before);
    expect(unmapped).toEqual(["unmapped"]);
  });
});

describe("the lines of blocking calls on the standard's pool", () => {
  it("are opened and heard by hundreds at once, each released only once its own call returned", async () => {
    const { desk, waits, made } = opened();
    const opening = Array.from({ length: manyLines }, (_, seed) => made(desk.open({ note: readingOf(seed).note })));
    await waits.waiting(manyLines);
    waits.openGate();
    const lines = await Promise.all(opening);
    const listening = new Waits();
    const hearing = lines.map((line) => made(desk.hear({ line })));
    await listening.waiting(manyLines);

    lines.forEach((line) => line.release());

    expect(listening.counts).toMatchObject({ linesReleased: 0, ...untouched });
    listening.openGate();
    expect(new Set(await Promise.all(hearing))).toEqual(new Set([1]));
    expect(listening.counts).toMatchObject({ linesReleased: manyLines, ...untouched });
  }, 60_000);

  it("are released without the event loop waiting for the call that holds them", async () => {
    const { desk, waits, made } = opened();
    waits.openGate();
    const line: DescribedHandle = await made(desk.open({ note: {} }));
    const shut = new Waits();
    const hearing = made(desk.hear({ line }));
    await shut.waiting(1);

    line.release();
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(shut.counts).toMatchObject({ waiting: 1, linesReleased: 0 });
    await expect(desk.hear({ line })).rejects.toBeInstanceOf(TypeError);
    shut.openGate();
    await hearing;
    expect(shut.counts).toMatchObject({ linesReleased: 1, ...untouched });
  });

  it("outlive a host destroyed and a pool closed while a call holds one", async () => {
    const waits = new Waits();
    waits.openGate();
    const standard = realStandard();
    const pool = standardBlockingCalls(standard)!;
    const { host } = createHostWorld({}, { contractsReader: standard, blockingCalls: pool });
    const library = alive(host.loadLibrary(declarationOf(standard), waitsLibraryPath));
    const desk = library.described.get("waits-desk") as unknown as Desk;
    const line = await desk.open({ note: {} });
    const shut = new Waits();
    const hearing = desk.hear({ line });
    await shut.waiting(1);

    await host.destroy();
    pool.close();

    expect(shut.counts).toMatchObject({ waiting: 1, linesReleased: 0 });
    shut.openGate();
    expect(await hearing).toBe(1);
    expect(shut.counts).toMatchObject({ linesReleased: 1, ...untouched });
  });
});
