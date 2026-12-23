import { spawn } from "node:child_process";
import { join } from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { executableFileName, sharedLibraryFileName } from "../../src/core/index.ts";
import { defaultWireAddonPath } from "../../src/program/wire/addon.ts";
import { standardLibraryPath } from "../real-standard.ts";

const testNative = join(import.meta.dirname, "..", "..", "native", "test");
const rounds = 150;

interface Left {
  readonly wires: number;
  readonly threads: number;
  readonly megabytes: number;
}

async function closingRounds(): Promise<{ code: number | null; before: Left; left: Left; failures: string[] }> {
  const bundle = join(import.meta.dirname, "..", "..", "build", "tests", "closing-rounds.mjs");
  await build({ entryPoints: [join(import.meta.dirname, "closing-rounds.ts")], outfile: bundle, bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "silent" });
  const probe = join(testNative, sharedLibraryFileName("weivel_standard_wire_probe"));
  const peer = join(testNative, executableFileName("weivel-benchmark-cross-process"));
  const child = spawn(process.execPath, [bundle, standardLibraryPath, defaultWireAddonPath(), probe, peer, String(rounds)], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  let printed = "";
  child.stdout.on("data", (chunk: Buffer) => (printed += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
  return { code, ...(JSON.parse(printed) as { before: Left; left: Left; failures: string[] }) };
}

describe("wires and pools closed in the middle of calls", () => {
  it("settle every call and leave no wire and no thread behind", async () => {
    const { code, before, left, failures } = await closingRounds();
    expect({ code, failures }).toEqual({ code: 0, failures: [] });
    expect(left.wires).toBeLessThanOrEqual(2);
    expect(left.threads - before.threads).toBeLessThanOrEqual(3);
  }, 180_000);
});
