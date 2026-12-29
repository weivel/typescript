import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { defaultWireAddonPath } from "../../src/program/wire/addon.ts";
import { standardLibraryPath } from "../real-standard.ts";

const bundle = join(import.meta.dirname, "..", "..", "build", "tests", "told-worker.mjs");
/** Where a process crashes it does so in most of its runs with this many. */
const workers = 10;
const callsEach = 6;
const runs = 3;

beforeAll(async () => {
  await build({ entryPoints: [join(import.meta.dirname, "told-worker.ts")], outfile: bundle, bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "silent" });
});

/** What each run said, or how it died. */
function runsOf(scene: string): unknown[] {
  return Array.from({ length: runs }, () => {
    const ran = spawnSync(process.execPath, [bundle, standardLibraryPath, defaultWireAddonPath(), scene, String(workers)], { encoding: "utf8", windowsHide: true, timeout: 25_000 });
    return ran.status === 0 ? (JSON.parse(ran.stdout) as unknown) : `${ran.status} ${ran.signal} ${ran.stderr.slice(-300)}`;
  });
}

describe("a definition handed in by a worker that was terminated", () => {
  it.each([
    ["refuses the calls that were lent it", "tell", { returned: workers * callsEach, rungAlone: 0, refusedAlone: 0 }],
    ["refuses later calls of a library that kept it", "ring", { returned: workers * callsEach, rungAlone: 0, refusedAlone: 0 }],
    ["refuses a thread of the library's own", "late", { returned: 0, rungAlone: workers, refusedAlone: workers }],
    ["refuses the calls that waited for the worker's event loop", "held", { returned: workers * callsEach, rungAlone: 0, refusedAlone: 0 }],
    ["ends with the worker whose own event loop calls it", "here", { returned: 0, rungAlone: 0, refusedAlone: 0 }],
  ])("%s", (_does, scene, said) => {
    expect(runsOf(scene)).toEqual(Array.from({ length: runs }, () => said));
  }, 90_000);
});
