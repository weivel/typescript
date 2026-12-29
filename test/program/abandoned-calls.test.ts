import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { defaultWireAddonPath } from "../../src/program/wire/addon.ts";
import { standardLibraryPath } from "../real-standard.ts";

const bundles = join(import.meta.dirname, "..", "..", "build", "tests");
const programs = ["abandoned-calls", "abandoned-calls-worker"];
const workers = 40;
/** One text many times over: the memory of a call is then far more than what the runtime itself may keep of a worker it ended. */
const characters = 1_048_576;
const copies = 8;
/** glibc otherwise keeps what was freed in an arena of each thread, which looks like a leak from outside. */
const givingBackFreedMemory = { MALLOC_ARENA_MAX: "1", MALLOC_MMAP_THRESHOLD_: "65536" };

beforeAll(async () => {
  await build({ entryPoints: programs.map((name) => join(import.meta.dirname, `${name}.ts`)), outdir: bundles, outExtension: { ".js": ".mjs" }, bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "silent" });
});

describe("a blocking call whose worker was terminated", () => {
  it("reads all it was handed until it returned, and leaves none of it behind", () => {
    const [program, worker] = programs.map((name) => join(bundles, `${name}.mjs`)) as [string, string];
    const ran = spawnSync(process.execPath, [program, worker, standardLibraryPath, defaultWireAddonPath(), String(workers), String(characters), String(copies)], { encoding: "utf8", windowsHide: true, timeout: 100_000, env: { ...process.env, ...givingBackFreedMemory } });

    expect(ran.status, ran.stderr).toBe(0);
    const { returned, changed, held } = JSON.parse(ran.stdout) as { returned: number; changed: number; held: number[] };
    expect({ returned, changed }).toEqual({ returned: workers, changed: 0 });
    expect(held.at(-1)! - held[0]!, `megabytes held: ${held.join(", ")}`).toBeLessThan(((workers - 10) * characters * copies) / 1_048_576 / 2);
  }, 120_000);
});
