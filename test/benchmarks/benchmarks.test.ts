import { readFileSync } from "node:fs";
import { join } from "node:path";
import koffi from "koffi";
import { describe, expect, it, vi } from "vitest";
import {
  benchmarkBlockingCall,
  benchmarkControlCall,
  benchmarkDefinitionCall,
  benchmarkDescribedCall,
  benchmarkLibraryCall,
  benchmarkSameLanguageCall,
  callsPerPath,
  loadLanguageBudget,
  noiseBoundsOf,
  pairRatio,
  ratioBound,
  readLanguageBudget,
  roundOrder,
  sameLanguageBound,
  tooNoisyToJudge,
  withinRatio,
  type FfiCallSummaries,
  type MeasuredPath,
  type NoiseBounds,
  type PathDecorator,
  type RatioGate,
  type Sampling,
  type Summary,
} from "../../src/benchmarks/index.ts";
import { loadCoreLibrary, type CoreLibrary } from "../../src/core/index.ts";
import { describedLibraryPath, echoLibraryPath } from "../host/world.ts";
import { coreLibraryPath } from "../real-core.ts";
import { standardLibraryPath } from "../real-standard.ts";

const libraries = { coreLibraryPath };
const kitBudgetPath = join(import.meta.dirname, "..", "..", "siblings", "conformance", "benchmarks", "typescript.txt");
const budget = loadLanguageBudget(kitBudgetPath);
const timeout = 120_000;
/** Enough batches to tell a slowed path apart, or to count crossings, at a fraction of the gate's run time. */
const briefSampling: Sampling = { warmupCalls: 1_000, callsPerBatch: 20, batches: 21 };
/**
 * @implNote Under Bun 1.4.4 two identical direct paths of one run differ by 25 to 57 percent (measured 2026-11-23 on
 * Windows, ten runs), so the pair has no quiet baseline to judge the weivel path against there.
 */
const sameLanguagePairJudges = !("Bun" in globalThis);

function report(name: string, summary: Summary): void {
  console.log(
    `weivel-benchmark ${name} runner=${process.platform}-${process.arch} node=${process.version}` +
      ` median_ns=${summary.median.toFixed(2)} lower_quartile_ns=${summary.lowerQuartile.toFixed(2)}` +
      ` upper_quartile_ns=${summary.upperQuartile.toFixed(2)} p99_ns=${summary.percentile99.toFixed(2)}`,
  );
}

function reportRatio(name: string, ratio: number): void {
  console.log(`weivel-benchmark ${name} runner=${process.platform}-${process.arch} ratio=${ratio.toFixed(4)}`);
}

function busyWait(nanoseconds: number): void {
  const end = process.hrtime.bigint() + BigInt(Math.round(nanoseconds));
  while (process.hrtime.bigint() < end) {
    continue;
  }
}

/** Spins `nanoseconds` before every call of the path named `slowedName`: the slowed path a red proof needs. */
function slowing(slowedName: string, nanoseconds: number): PathDecorator {
  return (name, path) => (name === slowedName ? (call) => (busyWait(nanoseconds), path(call)) : path);
}

/** The bound of the noisiest run still judged: a slowed path beyond it is told apart however noisy its own run was. */
function widestSameLanguageBound(): number {
  const bounds = noiseBoundsOf(budget)!;
  return sameLanguageBound(bounds, 1 + bounds.worst);
}

/** Counts every call of each measured path, by its name. */
function countingPaths(): { decorate: PathDecorator; calls: Map<string, number> } {
  const calls = new Map<string, number>();
  const decorate: PathDecorator = (name, path): MeasuredPath => (call) => {
    calls.set(name, (calls.get(name) ?? 0) + 1);
    return path(call);
  };
  return { decorate, calls };
}

type NativeFunction = (...parameters: unknown[]) => unknown;

function countedFunction(symbol: string, native: NativeFunction, crossings: Map<string, number>): NativeFunction {
  return (...parameters) => {
    crossings.set(symbol, (crossings.get(symbol) ?? 0) + 1);
    return native(...parameters);
  };
}

/** The core library bound as the layer binds it, with `symbols` counted on every call into C. */
function countingCoreLibrary(symbols: readonly string[], crossings: Map<string, number>): CoreLibrary {
  const library = loadCoreLibrary(coreLibraryPath);
  const functions = { ...library.functions } as Record<string, NativeFunction>;
  for (const symbol of symbols) {
    functions[symbol] = countedFunction(symbol, functions[symbol]!, crossings);
  }
  return { path: library.path, functions: functions as unknown as CoreLibrary["functions"] };
}

/** Runs `run` while every function koffi binds from a newly loaded library is counted on every call into C. */
async function withCountedKoffi<Answer>(crossings: Map<string, number>, run: () => Promise<Answer>): Promise<Answer> {
  const load = koffi.load;
  koffi.load = ((path: string, ...rest: unknown[]) => {
    const library = (load as (...parameters: unknown[]) => koffi.IKoffiLib)(path, ...rest);
    const bind = library.func.bind(library) as (...parameters: unknown[]) => NativeFunction;
    return Object.assign(Object.create(library) as koffi.IKoffiLib, {
      func: (symbol: string, ...signature: unknown[]) => countedFunction(symbol, bind(symbol, ...signature), crossings),
      unload: () => library.unload(),
    });
  }) as typeof koffi.load;
  try {
    return await run();
  } finally {
    koffi.load = load;
  }
}

function reportFfiPair(name: string, summaries: FfiCallSummaries): number {
  report(`${name}-bare`, summaries.bareCall);
  report(name, summaries.weivelCall);
  reportRatio(`${name}-over-bare`, summaries.roundRatio.median);
  return summaries.roundRatio.median;
}

/** The gate's bound on this platform; a platform no CI run has measured fails the gate rather than passing it. */
function boundHere(gate: RatioGate): number {
  const bound = ratioBound(budget, gate);
  if (bound === undefined) {
    throw new Error(`No CI run has measured ${gate} on ${process.platform}, so it has no bound and cannot pass.`);
  }
  return bound;
}

/** Spins long enough to push the weivel call past `bound` times the slowest bare call `measured` saw. */
function slowdownPast(bound: number, measured: FfiCallSummaries): number {
  return measured.bareCall.percentile99 * bound * 2;
}

describe("a same-language service call through weivel", () => {
  it.runIf(sameLanguagePairJudges)("costs what the same call made directly costs, within the noise measured in the same run, under Node", { timeout }, () => {
    const pair = benchmarkSameLanguageCall(libraries);
    report("same-language-direct", pair.direct);
    report("same-language-direct-again", pair.directAgain);
    report("same-language-through-weivel", pair.throughWeivel);
    const noise = pairRatio(pair.directAgain, pair.direct);
    reportRatio("same-language-noise", noise);
    const ratio = pairRatio(pair.throughWeivel, pair.direct);
    reportRatio("same-language-weivel", ratio);

    const bounds = noiseBoundsOf(budget);
    expect(bounds, `the budget gives no noise line for ${process.platform}, so the gate fails rather than passing unbounded`).toBeDefined();
    expect(tooNoisyToJudge(bounds!, noise), `the run was too noisy to judge: its two identical direct paths differed by ${noise.toFixed(4)}`).toBe(false);
    expect(withinRatio(ratio, sameLanguageBound(bounds!, noise))).toBe(true);
  });

  it("is told apart from the direct call once it is slowed", { timeout }, () => {
    const pair = benchmarkSameLanguageCall({
      ...libraries,
      sampling: { ...briefSampling, callsPerBatch: 1_000 },
      decorate: slowing("throughWeivel", 200),
    });

    expect(withinRatio(pairRatio(pair.throughWeivel, pair.direct), widestSameLanguageBound())).toBe(false);
  });
});

describe("a core control call through koffi", () => {
  it("costs at most its budgeted multiple of a bare call into the core", { timeout }, () => {
    const ratio = reportFfiPair("control-call", benchmarkControlCall(libraries));

    expect(ratio).toBeLessThanOrEqual(boundHere("controlCall"));
  });

  it("is over its budget once it is slowed past it", { timeout }, () => {
    const options = { ...libraries, sampling: briefSampling };
    const added = slowdownPast(boundHere("controlCall"), benchmarkControlCall(options));
    const slowed = benchmarkControlCall({ ...options, decorate: slowing("weivelCall", added) });

    expect(slowed.roundRatio.median).toBeGreaterThan(boundHere("controlCall"));
  });

  it("crosses into the core's weivel_get_service once for every call of both paths, with no drain or re-arm of its own", { timeout }, () => {
    const crossings = new Map<string, number>();
    const paths = countingPaths();
    const coreLibrary = countingCoreLibrary(
      ["weivel_get_service", "weivel_support_release", "weivel_next_event", "weivel_next_deadline"],
      crossings,
    );

    benchmarkControlCall({ ...libraries, coreLibrary, sampling: briefSampling, decorate: paths.decorate });

    expect(paths.calls.get("weivelCall")).toBe(callsPerPath(briefSampling));
    expect(paths.calls.get("bareCall")).toBe(callsPerPath(briefSampling));
    expect(crossings.get("weivel_get_service")).toBe(paths.calls.get("weivelCall")! + paths.calls.get("bareCall")!);
    expect(crossings.get("weivel_support_release") ?? 0).toBe(0);
    expect(crossings.get("weivel_next_deadline") ?? 0).toBe(0);
    expect(crossings.get("weivel_next_event") ?? 0).toBeLessThan(callsPerPath(briefSampling));
  });
});

describe("a library call through the host's bytes binding", () => {
  it("costs at most its budgeted multiple of a bare call into the library", { timeout }, async () => {
    const ratio = reportFfiPair("library-call", await benchmarkLibraryCall({ ...libraries, echoLibraryPath }));

    expect(ratio).toBeLessThanOrEqual(boundHere("libraryCall"));
  });

  it("is over its budget once it is slowed past it", { timeout }, async () => {
    const options = { ...libraries, echoLibraryPath, sampling: briefSampling };
    const added = slowdownPast(boundHere("libraryCall"), await benchmarkLibraryCall(options));
    const slowed = await benchmarkLibraryCall({ ...options, decorate: slowing("weivelCall", added) });

    expect(slowed.roundRatio.median).toBeGreaterThan(boundHere("libraryCall"));
  });

  it("crosses into the library's echo_echo once for every call of both paths, releasing every answer", { timeout }, async () => {
    const crossings = new Map<string, number>();
    const paths = countingPaths();

    await withCountedKoffi(crossings, () =>
      benchmarkLibraryCall({ ...libraries, echoLibraryPath, sampling: briefSampling, decorate: paths.decorate }),
    );

    const callsOfBothPaths = paths.calls.get("weivelCall")! + paths.calls.get("bareCall")!;
    expect(paths.calls.get("weivelCall")).toBe(callsPerPath(briefSampling));
    expect(paths.calls.get("bareCall")).toBe(callsPerPath(briefSampling));
    expect(crossings.get("echo_echo")).toBe(callsOfBothPaths);
    expect(crossings.get("echo_release")).toBe(callsOfBothPaths);
  });
});

describe("a library definition called through the definition a consumer resolved", () => {
  it("costs what the same operation called through the symbol's own pointer costs, within the run's noise", { timeout }, async () => {
    const pair = await benchmarkDefinitionCall({ ...libraries, echoLibraryPath });
    report("library-call-definition-direct", pair.direct);
    report("library-call-definition-direct-again", pair.directAgain);
    report("library-call-definition", pair.throughWeivel);
    const noise = pairRatio(pair.directAgain, pair.direct);
    reportRatio("library-call-definition-noise", noise);
    const ratio = pairRatio(pair.throughWeivel, pair.direct);
    reportRatio("library-call-definition-over-direct", ratio);

    const bounds = noiseBoundsOf(budget);
    expect(bounds, `the budget gives no noise line for ${process.platform}, so the gate fails rather than passing unbounded`).toBeDefined();
    expect(tooNoisyToJudge(bounds!, noise), `the run was too noisy to judge: its two identical direct paths differed by ${noise.toFixed(4)}`).toBe(false);
    expect(withinRatio(ratio, sameLanguageBound(bounds!, noise))).toBe(true);
  });

  it("is told apart from the direct call once it is slowed", { timeout }, async () => {
    const pair = await benchmarkDefinitionCall({
      ...libraries,
      echoLibraryPath,
      sampling: briefSampling,
      decorate: slowing("throughWeivel", 20_000),
    });

    expect(withinRatio(pairRatio(pair.throughWeivel, pair.direct), widestSameLanguageBound())).toBe(false);
  });
});

const describedOptions = { ...libraries, echoLibraryPath, describedLibraryPath, standardLibraryPath };

/** Every koffi.call made while each measured path runs, by the path's name and the address of the function called. */
function countingKoffiCalls(): { decorate: PathDecorator; calls: Map<string, Map<bigint, number>> } {
  const calls = new Map<string, Map<bigint, number>>();
  let running: string | undefined;
  const call = koffi.call.bind(koffi) as (...parameters: unknown[]) => unknown;
  vi.spyOn(koffi, "call").mockImplementation(((target: unknown, ...rest: unknown[]) => {
    if (running !== undefined) {
      const byAddress = calls.get(running) ?? new Map<bigint, number>();
      const address = koffi.address(target);
      byAddress.set(address, (byAddress.get(address) ?? 0) + 1);
      calls.set(running, byAddress);
    }
    return call(target, ...rest);
  }) as typeof koffi.call);
  const decorate: PathDecorator = (name, path): MeasuredPath => (index) => {
    running = name;
    try {
      return path(index);
    } finally {
      running = undefined;
    }
  };
  return { decorate, calls };
}

describe("a described operation through the generic binding", () => {
  it("costs at most its budgeted multiple of the same operation through a binding written by hand", { timeout }, async () => {
    const summaries = await benchmarkDescribedCall(describedOptions);
    report("described-call-echo", summaries.echoCall);
    const ratio = reportFfiPair("described-call", summaries);

    expect(ratio).toBeLessThanOrEqual(boundHere("describedCall"));
  });

  it("is over its budget once it is slowed past it", { timeout }, async () => {
    const options = { ...describedOptions, sampling: briefSampling };
    const added = slowdownPast(boundHere("describedCall"), await benchmarkDescribedCall(options));
    const slowed = await benchmarkDescribedCall({ ...options, decorate: slowing("weivelCall", added) });

    expect(slowed.roundRatio.median).toBeGreaterThan(boundHere("describedCall"));
  });

  it("calls reflect and releases its answer and its refusal once for every call of both paths, through the same functions", { timeout }, async () => {
    const counting = countingKoffiCalls();
    try {
      await benchmarkDescribedCall({ ...describedOptions, sampling: briefSampling, decorate: counting.decorate });
    } finally {
      vi.restoreAllMocks();
    }

    const bound = counting.calls.get("weivelCall")!;
    expect(bound.size).toBe(3);
    expect([...bound.values()]).toEqual([callsPerPath(briefSampling), callsPerPath(briefSampling), callsPerPath(briefSampling)]);
    expect(counting.calls.get("bareCall")).toEqual(bound);
    expect(counting.calls.has("echoCall")).toBe(false);
  });
});

describe("a blocking described operation through the generic binding", () => {
  it("costs at most its budgeted multiple of the same operation run on the same worker through a bare binding", { timeout }, async () => {
    const ratio = reportFfiPair("blocking-call", await benchmarkBlockingCall(describedOptions));

    expect(ratio).toBeLessThanOrEqual(boundHere("blockingCall"));
  });

  it("is over its budget once it is slowed past it", { timeout }, async () => {
    const options = { ...describedOptions, sampling: briefSampling };
    const added = slowdownPast(boundHere("blockingCall"), await benchmarkBlockingCall(options));
    const slowed = await benchmarkBlockingCall({ ...options, decorate: slowing("weivelCall", added) });

    expect(slowed.roundRatio.median).toBeGreaterThan(boundHere("blockingCall"));
  });
});

describe("the measuring", () => {
  it("starts each round one path later, so no path always follows the same one", () => {
    expect([0, 1, 2, 3].map((round) => roundOrder(["a", "b", "c"], round).join(""))).toEqual(["abc", "bca", "cab", "abc"]);
  });

  const bounds: NoiseBounds = { quiet: 0.01, worst: 0.2, margin: 3 };

  it("widens the same-language bound to a noisy run's own noise, and never below the quiet noise", () => {
    expect(sameLanguageBound(bounds, 1)).toBeCloseTo(1 + bounds.margin * bounds.quiet, 6);
    expect(sameLanguageBound(bounds, 1 / 1.5)).toBeCloseTo(1 + bounds.margin * 0.5, 6);
    expect(sameLanguageBound(bounds, 1.5)).toBeCloseTo(1 + bounds.margin * 0.5, 6);
  });

  it("refuses to judge a same-language run noisier than any the kit measured", () => {
    expect(tooNoisyToJudge(bounds, 1 + bounds.worst * 0.99)).toBe(false);
    expect(tooNoisyToJudge(bounds, 1 + bounds.worst * 1.01)).toBe(true);
    expect(tooNoisyToJudge(bounds, 1 / (1 + bounds.worst * 1.01))).toBe(true);
  });
});

describe("the bounds", () => {
  const kitLines = new Map(
    readFileSync(kitBudgetPath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        const fields = line.trim().split(" ");
        return [fields.slice(0, -1).join(" "), Number(fields.at(-1))] as const;
      }),
  );

  it("are the kit's: each gate's highest measured ratio on the kit's platform, times the kit's margin", () => {
    const margin = kitLines.get("ratio-margin")!;
    const nodePlatforms = { linux: "linux", win32: "windows", darwin: "macos" } as const;
    const gates = [
      ["controlCall", "control-call"],
      ["libraryCall", "library-call"],
      ["describedCall", "described-call"],
      ["blockingCall", "blocking-call"],
      ["engineCall", "engine-call"],
      ["engineInvoke", "engine-invoke"],
    ] as const;
    for (const [gate, kitGate] of gates) {
      for (const [nodePlatform, kitPlatform] of Object.entries(nodePlatforms)) {
        const line = kitLines.get(`${kitGate} ${kitPlatform}`);
        expect(ratioBound(budget, gate, nodePlatform)).toBe(line === undefined ? undefined : line * margin);
      }
      expect(ratioBound(budget, gate, "freebsd")).toBeUndefined();
    }
    const doubled = readLanguageBudget(readFileSync(kitBudgetPath, "utf8").replace(/^ratio-margin .*$/m, "ratio-margin 2"));
    expect(ratioBound(doubled, "controlCall", "linux")).toBe(kitLines.get("control-call linux")! * 2);
    for (const [nodePlatform, kitPlatform] of Object.entries(nodePlatforms)) {
      expect(noiseBoundsOf(budget, nodePlatform)).toEqual({
        quiet: kitLines.get(`quiet-noise ${kitPlatform}`),
        worst: kitLines.get(`worst-noise ${kitPlatform}`),
        margin: kitLines.get(`noise-margin ${kitPlatform}`),
      });
    }
    expect(noiseBoundsOf(budget, "freebsd")).toBeUndefined();
  });

  it("leave a platform the kit gives no described-call line unbounded, which fails its gate", () => {
    const linuxOnly = readLanguageBudget(readFileSync(kitBudgetPath, "utf8").replace(/^described-call (windows|macos) .*$/gm, ""));

    expect(ratioBound(linuxOnly, "describedCall", "linux")).toBe(kitLines.get("described-call linux")! * kitLines.get("ratio-margin")!);
    expect(ratioBound(linuxOnly, "describedCall", "win32")).toBeUndefined();
    expect(ratioBound(linuxOnly, "describedCall", "darwin")).toBeUndefined();
  });

  it("judge a same-language pair by the noise margin of the platform they run on", () => {
    const text = readFileSync(kitBudgetPath, "utf8").replace(/^noise-margin windows .*$/m, "noise-margin windows 4");
    const varied = readLanguageBudget(text);
    const windows = noiseBoundsOf(varied, "win32")!;

    expect(windows.margin).toBe(4);
    expect(noiseBoundsOf(varied, "linux")!.margin).toBe(kitLines.get("noise-margin linux"));
    expect(sameLanguageBound(windows, 1)).toBeCloseTo(1 + 4 * windows.quiet, 6);
    expect(noiseBoundsOf(readLanguageBudget(text.replace(/^noise-margin macos .*$/m, "")), "darwin")).toBeUndefined();
  });

  it("refuse a budget missing a margin, carrying a line the format does not define, or a number that is not positive", () => {
    const text = readFileSync(kitBudgetPath, "utf8");

    expect(() => readLanguageBudget(text.replace(/^ratio-margin .*$/m, ""))).toThrow(/names no ratioMargin/);
    expect(() => readLanguageBudget(`${text.replace(/^noise-margin .*$/gm, "")}\nnoise-margin 2.5\n`)).toThrow(/neither a gate/);
    expect(() => readLanguageBudget(`${text}\ndispatch-call linux 3\n`)).toThrow(/neither a gate/);
    expect(() => readLanguageBudget(text.replace(/^ratio-margin .*$/m, "ratio-margin 0"))).toThrow(/not a positive number/);
  });
});
