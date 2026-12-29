import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { defaultWireAddonPath } from "../../src/program/wire/addon.ts";
import { standardLibraryPath } from "../real-standard.ts";

const bundle = join(import.meta.dirname, "..", "..", "build", "tests", "told-worker.mjs");
/** Where the process crashes it does so in about every third run. */
const runs = 12;

it("a worker terminated while blocking calls tell a definition it handed in crashes no process", async () => {
  await build({ entryPoints: [join(import.meta.dirname, "told-worker.ts")], outfile: bundle, bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "silent" });

  const said = Array.from({ length: runs }, () => {
    const ran = spawnSync(process.execPath, [bundle, standardLibraryPath, defaultWireAddonPath()], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
    return ran.stdout.trim() || `${ran.status} ${ran.signal} ${ran.stderr.slice(-300)}`;
  });

  expect(said).toEqual(Array.from({ length: runs }, () => "survived"));
}, 90_000);
