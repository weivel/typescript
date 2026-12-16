import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { benchmarkEngineCall, benchmarkEngineInvoke, loadLanguageBudget, ratioBound } from "../../src/benchmarks/index.ts";
import { executableFileName, sharedLibraryFileName } from "../../src/core/index.ts";
import { defaultWireAddonPath } from "../../src/program/wire/addon.ts";
import { describedLibraryPath, echoLibraryPath } from "../host/world.ts";
import { coreLibraryPath } from "../real-core.ts";
import { standardLibraryPath } from "../real-standard.ts";

const repositoryRoot = join(import.meta.dirname, "..", "..");
const testNative = join(repositoryRoot, "native", "test");
const probeLibraryPath = join(testNative, sharedLibraryFileName("weivel_standard_wire_probe"));
const kitProgramPath = join(testNative, executableFileName("weivel-benchmark-cross-process"));
const providerBundle = join(repositoryRoot, "build", "benchmarks", "engine-provider.mjs");
const budget = loadLanguageBudget(join(repositoryRoot, "siblings", "conformance", "benchmarks", "typescript.txt"));
const timeout = 180_000;

/** The provider's half bundled once, inside the repository so its koffi import resolves to this package's koffi. */
beforeAll(async () => {
  mkdirSync(join(repositoryRoot, "build", "benchmarks"), { recursive: true });
  await build({
    entryPoints: [join(import.meta.dirname, "engine-provider.ts")],
    outfile: providerBundle,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    external: ["koffi"],
    logLevel: "silent",
  });
}, timeout);

describe("a JavaScript call to a JavaScript provider in another process", () => {
  it("costs at most its budgeted multiple of the kit's C to C call of the same operation", { timeout }, async () => {
    const reading = await benchmarkEngineCall({
      standardLibraryPath,
      wireAddonPath: defaultWireAddonPath(),
      probeLibraryPath,
      kitProgramPath,
      providerCommand: [process.execPath, providerBundle, standardLibraryPath, defaultWireAddonPath(), probeLibraryPath],
    });
    const runner = `${process.platform}-${process.arch}`;
    console.log(`weivel-benchmark engine-call-typescript runner=${runner} median_ns=${reading.typescript}`);
    console.log(`weivel-benchmark engine-call-c runner=${runner} median_ns=${reading.c}`);
    console.log(`weivel-benchmark engine-call runner=${runner} ratio=${reading.ratio.toFixed(4)}`);

    expect(reading.ratio).toBeGreaterThan(0);
    const bound = ratioBound(budget, "engineCall");
    if (bound !== undefined) {
      expect(reading.ratio).toBeLessThanOrEqual(bound);
    }
  });
});

describe("a blocking C operation on the standard's pool", () => {
  it("costs at most its budgeted multiple of the same operation on koffi's worker", { timeout }, async () => {
    const summaries = await benchmarkEngineInvoke({ coreLibraryPath, standardLibraryPath, describedLibraryPath, echoLibraryPath, wireAddonPath: defaultWireAddonPath() });
    const runner = `${process.platform}-${process.arch}`;
    console.log(`weivel-benchmark engine-invoke-koffi runner=${runner} median_ns=${summaries.bareCall.median.toFixed(0)}`);
    console.log(`weivel-benchmark engine-invoke-pool runner=${runner} median_ns=${summaries.weivelCall.median.toFixed(0)}`);
    console.log(`weivel-benchmark engine-invoke runner=${runner} ratio=${summaries.roundRatio.median.toFixed(4)}`);

    expect(summaries.roundRatio.median).toBeGreaterThan(0);
    const bound = ratioBound(budget, "engineInvoke");
    if (bound !== undefined) {
      expect(summaries.roundRatio.median).toBeLessThanOrEqual(bound);
    }
  });
});
