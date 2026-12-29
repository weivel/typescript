import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { defaultWireAddonPath } from "../../src/program/wire/addon.ts";
import { moreCallsThanWorkers, type ReelCounts } from "../library/reels.ts";
import { coreLibraryPath } from "../real-core.ts";
import { standardLibraryPath } from "../real-standard.ts";

const program = join(import.meta.dirname, "..", "..", "build", "tests", "held-reels.mjs");
const runExit = 7;
const bound = 1500;
const longerBound = 60_000;

interface Ran {
  readonly code: number | null;
  readonly said: string;
  /** What the library had counted each time the program looked, the last time just before it ended. */
  readonly counts: readonly ReelCounts[];
}

function run(milliseconds: number, returning: "never" | "soon", route: "pool" | "worker"): Ran {
  const ran = spawnSync(process.execPath, [program, coreLibraryPath, standardLibraryPath, defaultWireAddonPath(), String(milliseconds), returning, route], {
    encoding: "utf8",
    windowsHide: true,
  });
  const lines = ran.stdout.split("\n").filter((line) => line.endsWith("}"));
  return { code: ran.status, said: ran.stderr, counts: lines.map((line) => JSON.parse(line) as ReelCounts) };
}

beforeAll(async () => {
  await build({ entryPoints: [join(import.meta.dirname, "held-reels.ts")], outfile: program, bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "silent" });
});

describe.each(["pool", "worker"] as const)("a process that ends while blocking calls on the %s hold handles of its library", { timeout: 2 * longerBound }, (route) => {
  it("ends at its bound with no handle released under a call that never returns", () => {
    const { code, said, counts } = run(bound, "never", route);

    expect(code, said).toBe(runExit);
    expect(said).toContain("so its process is ended");
    expect(counts.length).toBeGreaterThan(1);
    expect(counts.at(-1)).toMatchObject({ released: 0, releasedUnderCall: 0, metReleased: 0 });
  });

  it("ends by itself once the calls returned, each handle released after its own", () => {
    const { code, said, counts } = run(longerBound, "soon", route);

    expect({ code, said }).toEqual({ code: runExit, said: "" });
    expect(counts.map(({ released }) => released)).toEqual([0, moreCallsThanWorkers]);
    expect(counts.at(-1)).toMatchObject({ entered: moreCallsThanWorkers, releasedUnderCall: 0, metReleased: 0 });
  });
});
