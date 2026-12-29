import { pbkdf2 } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import koffi from "koffi";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BlockingCalls, BoundDefinition } from "../../src/host/index.ts";
import { standardBlockingCalls } from "../../src/program/wire/blocking.ts";
import type { LibraryDeclaration } from "../../src/standard/index.ts";
import { realStandard } from "../real-standard.ts";
import { alive, createHostWorld, describedLibraryPath, plugin, pluginDirectory, registerDirectory } from "./world.ts";

const fixtureDirectory = join(import.meta.dirname, "..", "..", "siblings", "standard", "test", "described");
const walkerId = "described-walker";

function walkerThrough(withPool: boolean): BoundDefinition {
  const blockingCalls = withPool ? standardBlockingCalls(realStandard()) : undefined;
  expect(withPool ? blockingCalls : undefined).toEqual(withPool ? expect.anything() : undefined);
  return walkerWith(blockingCalls).walker;
}

function walkerWith(blockingCalls: BlockingCalls | undefined): { readonly walker: BoundDefinition; readonly host: { destroy(): Promise<void> } } {
  const standard = realStandard();
  const declaration = standard.readLibrary(readFileSync(join(fixtureDirectory, "library.json"), "utf8")).value as LibraryDeclaration;
  const world = createHostWorld(
    {},
    { contractsReader: standard, ...(blockingCalls === undefined ? {} : { blockingCalls }) },
  );
  alive(world.host.loadLibrary(declaration, describedLibraryPath));
  const handles = registerDirectory(world, pluginDirectory([plugin({ importName: "holder", services: { consumes: [walkerId] } })]));
  const context = alive(world.host.open(handles.registered.get("holder")!));
  return { walker: context.services.get(context.service(walkerId)) as BoundDefinition, host: world.host };
}

/** Occupies every thread of libuv's pool for a while; settles once they are free again. */
function occupyLibuvPool(): Promise<void> {
  const threads = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
  return Promise.all(
    Array.from({ length: threads }, () => new Promise<void>((resolve) => pbkdf2("weivel", "salt", 600_000, 32, "sha512", () => resolve()))),
  ).then(() => undefined);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a blocking described operation given the standard's pool", () => {
  it("answers as through koffi's worker", async () => {
    expect(await walkerThrough(true).wait!({ ticks: 7 })).toBe(7);
  });

  it("answers while every thread of libuv's pool is busy", async () => {
    const walker = walkerThrough(true);
    let libuvFree = false;
    const occupied = occupyLibuvPool().then(() => {
      libuvFree = true;
    });
    expect(await walker.wait!({ ticks: 3 })).toBe(3);
    expect(libuvFree).toBe(false);
    await occupied;
  }, 60_000);

  it("answers a call that runs as the pool is closed, and refuses the next", async () => {
    const pool = standardBlockingCalls(realStandard())!;
    const { walker } = walkerWith(pool);
    const running = walker.wait!({ ticks: 5 });
    pool.close();
    expect(await running).toBe(5);
    await expect(walker.wait!({ ticks: 6 })).rejects.toThrow(/closed/);
  });

  it("gives back what a call holds when the pool refuses it by throwing", async () => {
    const pool = standardBlockingCalls(realStandard())!;
    const freed: string[] = [];
    const refusing: BlockingCalls = {
      prepare: (description) => pool.prepare(description),
      release: (calls) => pool.release(calls),
      makeDefinition: (description) => pool.makeDefinition(description),
      begin: () => {
        const call = pool.begin();
        return {
          allocate: (byteSize) => call.allocate(byteSize),
          bytes: (bytes) => call.bytes(bytes),
          text: (text) => call.text(text),
          invoke: () => {
            throw new Error("the pool takes no call");
          },
          free: () => {
            freed.push("memory");
            call.free();
          },
        };
      },
    };
    const { walker } = walkerWith(refusing);

    await expect(walker.wait!({ ticks: 5 })).rejects.toThrow("the pool takes no call");

    expect(freed).toEqual(["memory"]);
  });

  it("has what was prepared for a library freed once, after the call that runs as its host is destroyed", async () => {
    const standard = realStandard();
    const freed = vi.spyOn(standard, "releaseCalls");
    const prepared = vi.spyOn(standard, "prepareCalls");
    const { walker, host } = walkerWith(standardBlockingCalls(standard));
    const running = walker.wait!({ ticks: 5 });
    await host.destroy();
    expect(await running).toBe(5);
    await vi.waitFor(() => expect(freed).toHaveBeenCalledTimes(1));
    expect(freed.mock.calls[0]![0]).toBe(prepared.mock.results[0]!.value);
    expect(prepared).toHaveBeenCalledTimes(1);
  });

  it("is bound through the koffi types of the first library that said the same", async () => {
    await walkerThrough(true).wait!({ ticks: 1 });
    const structs = vi.spyOn(koffi, "struct");
    const prototypes = vi.spyOn(koffi, "proto");
    expect(await walkerThrough(true).wait!({ ticks: 2 })).toBe(2);
    expect({ structs: structs.mock.calls.length, prototypes: prototypes.mock.calls.length }).toEqual({ structs: 0, prototypes: 0 });
  });

  it("answers a call made while the same operation of another host's library is being called", async () => {
    const [outer, inner] = [walkerThrough(false), walkerThrough(false)];
    const outerCursor = await outer.open!({ label: "walk", start: 100 });
    const innerCursor = await inner.open!({ label: "walk", start: 7 });
    let nested: Promise<unknown> | undefined;
    const visit = {
      cursor: outerCursor,
      get skip() {
        nested = inner.visit!({ visit: { cursor: innerCursor, skip: 1, steps: [] } });
        return 20;
      },
      steps: [3],
    };
    expect(await outer.visit!({ visit })).toBe(123);
    expect(await nested).toBe(8);
  });

  it("frees every block of a nested call that could not be made", async () => {
    const [outer, inner] = [walkerThrough(false), walkerThrough(false)];
    const outerCursor = await outer.open!({ label: "walk", start: 100 });
    const innerCursor = await inner.open!({ label: "walk", start: 7 });
    let nested: Promise<unknown> | undefined;
    const visit = {
      cursor: outerCursor,
      get skip() {
        vi.spyOn(koffi, "call").mockImplementationOnce(() => {
          throw new Error("the call could not be made");
        });
        nested = inner.visit!({ visit: { cursor: innerCursor, skip: 1, steps: [] } });
        nested.catch(() => undefined);
        return 20;
      },
      steps: [3],
    };
    const allocated = vi.spyOn(koffi, "alloc");
    const freed = vi.spyOn(koffi, "free");
    expect(await outer.visit!({ visit })).toBe(123);
    await expect(nested).rejects.toThrow("the call could not be made");
    const blocks = allocated.mock.results.map(({ value }) => value as object);
    expect(blocks.filter((block) => !freed.mock.calls.some(([given]) => given === block))).toEqual([]);
  });
});
