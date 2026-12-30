import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import koffi from "koffi";
import { Status } from "../core/constants.js";
import { readDescription, type Description } from "../host/description/reader.js";
import { loadStandard } from "../standard/index.js";
import { loadWireAddon } from "../program/wire/addon.js";
import { EngineOutcome } from "../program/wire/records.js";
import { Wire, type WireMirror } from "../program/wire/wire.js";

/** The kit's probe contract (`test/wire/probe.h` of the standard), read from its test library and checked. */
interface ProbeContract {
  readonly description: Description;
  readonly pointer: bigint;
}

/** How the kit times an engine row: 5 repetitions of 2,000 timed calls after 200 to warm up, the fastest median. */
const warmUpCalls = 200;
const timedCalls = 2000;
const repetitions = 5;
const capability = "wire.probe";
const boundMillis = 30_000;

export interface EngineCallOptions {
  readonly standardLibraryPath?: string;
  readonly wireAddonPath?: string;
  /** The standard's `weivel_standard_wire_probe` test library. */
  readonly probeLibraryPath: string;
  /** The kit's `weivel-benchmark-cross-process`. */
  readonly kitProgramPath: string;
  /** The command that runs `serveProbeOverTheWire` in another Node process, the endpoint and secret appended. */
  readonly providerCommand: readonly string[];
}

/** The fastest repetition's median of each side, in nanoseconds a call, and their ratio. */
export interface EngineCallReading {
  readonly typescript: number;
  readonly c: number;
  readonly ratio: number;
}

function probeContract(standardLibraryPath: string | undefined, probeLibraryPath: string): ProbeContract {
  const standard = loadStandard(standardLibraryPath);
  const pointer = (koffi.load(probeLibraryPath).func("wire_probe_description", "void *", []) as () => object)();
  if (standard.checkDescription(pointer).status !== Status.Ok) {
    throw new Error("The standard refuses the probe's description.");
  }
  return { description: readDescription(pointer), pointer: koffi.address(pointer) };
}

/** The probe's `scalars` as the kit's C provider answers it (`benchmarks/engine_probe.c`). */
const probeProvider = {
  scalars({ flags, big, delta, ratio, amount }: { flags: number; big: number; delta: number; ratio: number; amount: number }) {
    return { inverted: ~flags >>> 0, doubled: big * 2, negated: -delta, half: ratio / 2, grown: amount + 1 };
  },
};

/** A platform endpoint unique to this run, and the directory to remove after it (empty on Windows). */
function freshEndpoint(): { endpoint: string; directory: string } {
  const name = `weivel-engine-${randomBytes(6).toString("hex")}`;
  if (process.platform === "win32") {
    return { endpoint: `\\\\.\\pipe\\${name}`, directory: "" };
  }
  const directory = mkdtempSync("/tmp/weivel-engine-");
  return { endpoint: join(directory, "probe"), directory };
}

/**
 * Serves the probe from JavaScript at `endpoint` to a peer proving `secretHex`, through the addon and the pump, until
 * its standard input ends; prints `ready` once it listens.
 */
export async function serveProbeOverTheWire(endpoint: string, secretHex: string, options: { standardLibraryPath?: string; wireAddonPath?: string; probeLibraryPath: string }): Promise<void> {
  const contract = probeContract(options.standardLibraryPath, options.probeLibraryPath);
  const wire = new Wire(loadWireAddon(options.wireAddonPath), loadStandard(options.standardLibraryPath), {});
  wire.contract(capability, contract.description, contract.pointer);
  const secret = Buffer.from(secretHex, "hex");
  const exportId = wire.listen([capability], endpoint, secret);
  if (typeof exportId === "string") {
    throw new Error(`The probe could not listen: ${exportId}`);
  }
  const provider = wire.provide(exportId, "probe-provider", "probe-provider", new Map([[capability, probeProvider]]));
  if (provider === undefined) {
    throw new Error("The engine refused the probe's provider.");
  }
  process.stdout.write("ready\n");
  await new Promise<void>((resolve) => {
    process.stdin.on("end", resolve).on("close", resolve).resume();
  });
  const idle = wire.withdraw(provider);
  wire.accepted(exportId).forEach((connection) => wire.end(connection));
  await idle;
  wire.close();
}

function median(samples: number[]): number {
  return samples.sort((left, right) => left - right)[Math.floor(samples.length / 2)]!;
}

async function waitFor(child: ChildProcess, line: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let seen = "";
    const timer = setTimeout(() => reject(new Error(`The provider did not print ${line} within ${boundMillis} ms`)), boundMillis);
    child.stdout!.on("data", (chunk: Buffer) => {
      seen += chunk.toString();
      if (seen.includes(line)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => reject(new Error(`The provider exited with ${code} before it was ready`)));
  });
}

/** The fastest median of `repetitions` runs of `timedCalls` calls of `scalars` through `probe`, after a warm-up. */
async function timeScalars(probe: { scalars(inputs: object): Promise<unknown> }): Promise<number> {
  const call = (at: number): Promise<unknown> => probe.scalars({ flags: at, big: 4, delta: -7, ratio: 9, amount: 2 });
  for (let at = 0; at < warmUpCalls; at++) {
    await call(at);
  }
  const medians: number[] = [];
  for (let repetition = 0; repetition < repetitions; repetition++) {
    const samples: number[] = new Array(timedCalls);
    for (let at = 0; at < timedCalls; at++) {
      const began = process.hrtime.bigint();
      const answered = (await call(at)) as { inverted: number };
      samples[at] = Number(process.hrtime.bigint() - began);
      if (answered.inverted !== ~at >>> 0) {
        throw new Error("scalars answered something else than the probe answers");
      }
    }
    medians.push(median(samples));
  }
  return Math.min(...medians);
}

/** The JavaScript consumer's reading: the probe served by JavaScript in another Node process, both through the addon. */
async function typescriptReading(options: EngineCallOptions): Promise<number> {
  const { endpoint, directory } = freshEndpoint();
  const secret = randomBytes(32);
  const [command, ...commandArguments] = options.providerCommand;
  const provider = spawn(command!, [...commandArguments, endpoint, secret.toString("hex")], { stdio: ["pipe", "pipe", "inherit"] });
  const contract = probeContract(options.standardLibraryPath, options.probeLibraryPath);
  let mirrored: (mirror: WireMirror) => void = () => {};
  const mirror = new Promise<WireMirror>((resolve) => {
    mirrored = resolve;
  });
  let ended: () => void = () => {};
  const connectionEnded = new Promise<void>((resolve) => {
    ended = resolve;
  });
  const wire = new Wire(loadWireAddon(options.wireAddonPath), loadStandard(options.standardLibraryPath), {
    mirror: (offered) => {
      wire.mirrored(offered.id, true);
      mirrored(offered);
    },
    withdrawn: (id) => wire.forget(id),
    ended: () => ended(),
  });
  try {
    await waitFor(provider, "ready");
    wire.contract(capability, contract.description, contract.pointer);
    const answer = await wire.connect(endpoint, secret);
    if (answer?.outcome !== EngineOutcome.Done) {
      throw new Error(`The consumer could not connect: ${answer?.detail ?? "there was no thread for it"}`);
    }
    const probe = (await mirror).capabilities[0]!.implementation as { scalars(inputs: object): Promise<unknown> };
    const reading = await timeScalars(probe);
    wire.end(answer.connection);
    await connectionEnded;
    return reading;
  } finally {
    wire.close();
    provider.stdin!.end();
    await new Promise((resolve) => provider.once("exit", resolve));
    if (directory !== "") {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

/** The kit's C to C reading of the same call: its `call` mode on its own `serve-engine`, timed as `engine-round-trip-64`. */
async function cReading(kitProgramPath: string): Promise<number> {
  const { endpoint, directory } = freshEndpoint();
  const env = { ...process.env, WEIVEL_BENCHMARK_CROSS_PROCESS_SECRET: randomBytes(32).toString("hex") };
  const server = spawn(kitProgramPath, ["serve-engine", endpoint], { env, stdio: "ignore" });
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const caller = spawn(kitProgramPath, ["call", endpoint], { env, stdio: ["ignore", "pipe", "inherit"] });
      let printed = "";
      caller.stdout!.on("data", (chunk: Buffer) => {
        printed += chunk.toString();
      });
      caller.once("exit", (code) => (code === 0 ? resolve(printed) : reject(new Error(`The kit's call mode exited with ${code}`))));
    });
    const line = output.split(/\r?\n/).find((candidate) => candidate.startsWith("call-round-trip-64 "));
    if (line === undefined) {
      throw new Error("The kit's call mode printed no call-round-trip-64");
    }
    return Number(line.split(" ")[1]);
  } finally {
    server.kill();
    if (directory !== "") {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

/**
 * The `engine-call` row (spec 10.11): a JavaScript consumer calling the probe's `scalars` on a JavaScript provider in
 * another Node process, both through the addon and the pump, over the kit's C to C reading of the same call taken in
 * the same run.
 */
export async function benchmarkEngineCall(options: EngineCallOptions): Promise<EngineCallReading> {
  const typescript = await typescriptReading(options);
  const c = await cReading(options.kitProgramPath);
  return { typescript, c, ratio: typescript / c };
}
