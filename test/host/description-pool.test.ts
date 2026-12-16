import { pbkdf2 } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BoundDefinition } from "../../src/host/index.ts";
import { standardBlockingCalls } from "../../src/program/wire/blocking.ts";
import type { LibraryDeclaration } from "../../src/standard/index.ts";
import { realStandard } from "../real-standard.ts";
import { alive, createHostWorld, describedLibraryPath, plugin, pluginDirectory, registerDirectory } from "./world.ts";

const fixtureDirectory = join(import.meta.dirname, "..", "..", "siblings", "standard", "test", "described");
const walkerId = "described-walker";

function walkerThrough(withPool: boolean): BoundDefinition {
  const standard = realStandard();
  const declaration = standard.readLibrary(readFileSync(join(fixtureDirectory, "library.json"), "utf8")).value as LibraryDeclaration;
  const blockingCalls = withPool ? standardBlockingCalls(standard) : undefined;
  expect(withPool ? blockingCalls : undefined).toEqual(withPool ? expect.anything() : undefined);
  const world = createHostWorld(
    {},
    { descriptionCheck: (description, definition) => standard.checkDescription(description, definition), ...(blockingCalls === undefined ? {} : { blockingCalls }) },
  );
  alive(world.host.loadLibrary(declaration, describedLibraryPath));
  const handles = registerDirectory(world, pluginDirectory([plugin({ importName: "holder", services: { consumes: [walkerId] } })]));
  const context = alive(world.host.open(handles.registered.get("holder")!));
  return context.services.get(context.service(walkerId)) as BoundDefinition;
}

/** Occupies every thread of libuv's pool for a while; settles once they are free again. */
function occupyLibuvPool(): Promise<void> {
  const threads = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
  return Promise.all(
    Array.from({ length: threads }, () => new Promise<void>((resolve) => pbkdf2("weivel", "salt", 600_000, 32, "sha512", () => resolve()))),
  ).then(() => undefined);
}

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

});
