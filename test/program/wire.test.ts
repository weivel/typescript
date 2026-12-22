import { execSync, spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { join } from "node:path";
import koffi from "koffi";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executableFileName, sharedLibraryFileName, Status } from "../../src/core/index.ts";
import { bindDefinitionSynchronously, DescribedCallError } from "../../src/host/index.ts";
import { readDescription } from "../../src/host/description/reader.ts";
import { defaultWireAddonPath, loadWireAddon } from "../../src/program/wire/addon.ts";
import { Wire, type WireListener, type WireMirror } from "../../src/program/wire/wire.ts";
import { realStandard, standardLibraryPath } from "../real-standard.ts";

const testNative = join(import.meta.dirname, "..", "..", "native", "test");
const probeContract = { capability: "probe", library: join(testNative, sharedLibraryFileName("weivel_standard_wire_probe")), symbol: "wire_probe_description" };
const mirrorContract = { capability: "mirror", library: join(testNative, sharedLibraryFileName("weivel_standard_described")), symbol: "described_mirror_description" };
type Contract = typeof probeContract;
const opened: Wire[] = [];
const directories: string[] = [];

afterEach(() => {
  opened.splice(0).forEach((wire) => wire.close());
  directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true }));
  vi.restoreAllMocks();
});

function contractOf(contract: Contract): { description: ReturnType<typeof readDescription>; pointer: bigint } {
  const standard = realStandard();
  const pointer = (koffi.load(contract.library).func(contract.symbol, "void *", []) as () => object)();
  expect(standard.checkDescription(pointer, null).status).toBe(Status.Ok);
  return { description: readDescription(pointer), pointer: koffi.address(pointer) };
}

function endpoint(): string {
  const name = `weivel-wire-test-${randomBytes(6).toString("hex")}`;
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\${name}`;
  }
  const directory = mkdtempSync("/tmp/weivel-wire-");
  directories.push(directory);
  return join(directory, "w");
}

function wire(listener: WireListener, contract: Contract, withdrawalMilliseconds?: number): Wire {
  const made = new Wire(loadWireAddon(defaultWireAddonPath()), realStandard(), listener, withdrawalMilliseconds);
  const read = contractOf(contract);
  made.contract(contract.capability, read.description, read.pointer);
  opened.push(made);
  return made;
}

/** An exporting wire serving `provider` and an importing wire connected to it, resolving the importer's mirror. */
function pair(provider: object, importerListener: WireListener = {}, contract: Contract = probeContract) {
  const exporter = wire({}, contract);
  const at = endpoint();
  const secret = randomBytes(32);
  const exportId = exporter.listen([contract.capability], at, secret) as number;
  const providerId = exporter.provide(exportId, "p", "p", new Map([[contract.capability, provider]]))!;
  let mirrored: (mirror: WireMirror) => void = () => {};
  const mirror = new Promise<WireMirror>((resolve) => (mirrored = resolve));
  const importer: Wire = wire({
    withdrawn: (id) => importer.forget(id),
    ...importerListener,
    mirror: (offered) => {
      importer.mirrored(offered.id, true);
      mirrored(offered);
      importerListener.mirror?.(offered);
    },
  }, contract);
  importer.connect(at, secret);
  return { exporter, importer, providerId, probe: mirror.then((offered) => offered.capabilities[0]!.implementation as Record<string, (inputs: object) => Promise<unknown>>) };
}

const scalars = () => ({ inverted: 0, doubled: 0, negated: 0, half: 0, grown: 0 });

describe("the wire between two JavaScript programs", () => {
  it("calls an operation that takes no input", async () => {
    const counts = { reflections: 0, trees: 0, refusals: 0 };
    const { probe: mirror } = pair({ invert: ({ flags }: { flags: number }) => ~flags >>> 0, count_releases: () => counts }, {}, mirrorContract);
    expect(await (await mirror).count_releases!({})).toMatchObject(counts);
  });

  it("refuses an answer that does not stage, so the caller hears it and the provider still becomes idle", async () => {
    const { exporter, providerId, probe: mirror } = pair({ scalars, find: () => "has\u0000nul" });
    await expect((await mirror).find!({ key: "k", keys: [], bytes: new Uint8Array() })).rejects.toThrow(/NUL/);
    await exporter.withdraw(providerId);
  });

  it("rejects every call still waiting when it closes", async () => {
    const { importer, probe: mirror } = pair({ scalars: () => new Promise(() => {}) });
    const waiting = (await mirror).scalars!({ flags: 1 });
    importer.close();
    await expect(waiting).rejects.toThrow(/closed/);
  });

  it("refuses a u32 out of range or not whole before anything crosses", async () => {
    const seen: unknown[] = [];
    const { probe: mirror } = pair({ scalars: (inputs: { flags: number }) => (seen.push(inputs.flags), scalars()) });
    const called = await mirror;
    for (const flags of [2 ** 32 + 5, -1, 1.9]) {
      await expect(called.scalars!({ flags })).rejects.toThrow(/whole number/);
    }
    expect(seen).toEqual([]);
  });

  it("dispatches every record after one whose listener throws, and surfaces the throw", async () => {
    const surfaced: unknown[] = [];
    const realSetImmediate = globalThis.setImmediate;
    vi.spyOn(globalThis, "setImmediate").mockImplementation(((callback: () => void) => {
      try {
        callback();
      } catch (error) {
        surfaced.push(error);
      }
      return realSetImmediate(() => {});
    }) as typeof setImmediate);
    let listed = false;
    const { probe: mirror } = pair({ scalars }, { mirror: () => { throw new Error("listener threw"); }, listed: () => (listed = true) });
    await mirror;
    await vi.waitFor(() => expect(listed).toBe(true));
    expect(surfaced.map((error) => (error as Error).message)).toEqual(["listener threw"]);
  });
});

describe("a mirror's surface", () => {
  it("offers the operations a bound C definition of its contract offers, and no release", async () => {
    let entry = 0;
    const { importer, probe: mirror } = pair({ scalars }, { mirror: (offered) => (entry = offered.capabilities[0]!.entry) });
    const offered = await mirror;
    const bound = bindDefinitionSynchronously(pointerAt(importer.standIn(entry)!), (koffi.load(probeContract.library).func(probeContract.symbol, "void *", []) as () => object)());
    expect(Object.keys(offered).sort()).toEqual(Object.keys(bound).sort());
    expect(Object.keys(offered).filter((name) => name.startsWith("release_"))).toEqual([]);
  });

  it("frees a handle it was answered once that handle is released, and only once", async () => {
    const released: unknown[] = [];
    const cursor = { walk: "the provider's cursor" };
    const { probe: mirror } = pair({ open: () => cursor, release_cursor: (handle: unknown) => released.push(handle) });
    const opened = (await (await mirror).open!({ label: "walk" })) as { release(): void };
    opened.release();
    opened.release();
    await vi.waitFor(() => expect(released).toEqual([cursor]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(released).toEqual([cursor]);
  });
});

/** A pointer object for `address`, as koffi reads one back from memory. */
function pointerAt(address: bigint): object {
  const slot = koffi.alloc("uint64_t", 1) as object;
  new DataView(koffi.view(slot, 8)).setBigUint64(0, address, true);
  const pointer = koffi.decode(slot, "void *") as object;
  koffi.free(slot);
  return pointer;
}

describe("a C caller in a JavaScript program", () => {
  it("calls a C provider in another program through the engine's stand-in, on the marked event loop", async () => {
    const at = endpoint();
    const secret = randomBytes(32);
    const server = spawn(join(testNative, executableFileName("weivel-benchmark-cross-process")), ["serve-engine", at], {
      env: { ...process.env, WEIVEL_BENCHMARK_CROSS_PROCESS_SECRET: secret.toString("hex") },
      stdio: "ignore",
    });
    try {
      let mirrored: (mirror: WireMirror) => void = () => {};
      const mirror = new Promise<WireMirror>((resolve) => (mirrored = resolve));
      const importer: Wire = wire(
        {
          mirror: (offered) => {
            importer.mirrored(offered.id, true);
            mirrored(offered);
          },
          withdrawn: (id) => importer.forget(id),
        },
        probeContract,
      );
      let connected: number | string = "";
      await vi.waitFor(() => {
        connected = importer.connect(at, secret);
        expect(typeof connected).toBe("number");
      }, { timeout: 10_000, interval: 50 });
      const offered = (await mirror).capabilities.find((capability) => capability.capability === "probe")!;
      const address = importer.standIn(offered.entry);
      expect(address).not.toBeNull();
      const contract = contractOf(probeContract);
      const standIn = bindDefinitionSynchronously(pointerAt(address!), (koffi.load(probeContract.library).func(probeContract.symbol, "void *", []) as () => object)());
      expect(contract.description.operations.some((operation) => operation.name === "scalars")).toBe(true);
      expect(standIn.scalars!({ flags: 5, big: 4, delta: -7, ratio: 9, amount: 2 })).toEqual({ inverted: ~5 >>> 0, doubled: 8, negated: 7, half: 4.5, grown: 3 });
    } finally {
      server.kill();
    }
  }, 30_000);
});

/** The kit's `serve-probe` peer, a C exporter of the whole probe, with each line it printed for a call or release. */
function probePeer(at: string, secret: Buffer) {
  const peer = spawn(join(testNative, executableFileName("weivel-benchmark-cross-process")), ["serve-probe", at], {
    env: { ...process.env, WEIVEL_BENCHMARK_CROSS_PROCESS_SECRET: secret.toString("hex") },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const lines: string[] = [];
  let partial = "";
  peer.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const read = (partial + chunk).split(/\r?\n/);
    partial = read.pop()!;
    lines.push(...read);
  });
  return { peer, lines };
}

/** A JavaScript importer connected to the peer at `at`, its mirror of the probe, and each mirror it saw withdrawn. */
async function mirrorOfPeer(at: string, secret: Buffer) {
  const withdrawn: number[] = [];
  let mirrored: (mirror: WireMirror) => void = () => {};
  const mirror = new Promise<WireMirror>((resolve) => (mirrored = resolve));
  const importer: Wire = wire(
    {
      mirror: (offered) => {
        importer.mirrored(offered.id, true);
        mirrored(offered);
      },
      withdrawn: (id) => {
        withdrawn.push(id);
        importer.forget(id);
      },
    },
    probeContract,
  );
  await vi.waitFor(() => expect(typeof importer.connect(at, secret)).toBe("number"), { timeout: 10_000, interval: 50 });
  const offered = await mirror;
  const probe = offered.capabilities.find((capability) => capability.capability === "probe")!.implementation as Record<string, (inputs?: object) => Promise<unknown>>;
  return { id: offered.id, probe, withdrawn };
}

describe("a JavaScript consumer of a C provider in another program", () => {
  const peers: ReturnType<typeof spawn>[] = [];
  afterEach(() => {
    peers.splice(0).forEach((peer) => peer.kill());
  });

  async function connected() {
    const at = endpoint();
    const secret = randomBytes(32);
    const { peer, lines } = probePeer(at, secret);
    peers.push(peer);
    return { peer, lines, ...(await mirrorOfPeer(at, secret)) };
  }

  it("calls scalars and hears each answered", async () => {
    const { probe, lines } = await connected();
    expect(await probe.scalars!({ flags: 5, big: 4, delta: -7, ratio: 9, amount: 2 })).toEqual({ inverted: ~5 >>> 0, doubled: 8, negated: 7, half: 4.5, grown: 3 });
    await vi.waitFor(() => expect(lines).toContain("called scalars"));
  }, 30_000);

  it("hands a value tree across and is answered the same tree", async () => {
    const { probe, lines } = await connected();
    const value = { name: "tree", items: [1, "two", null, false, { deep: [true] }] };
    expect(await probe.tree!({ value })).toEqual(value);
    await vi.waitFor(() => expect(lines).toEqual(expect.arrayContaining(["called tree", "released tree"])));
  }, 30_000);

  it("opens a cursor, steps it and releases it, the peer hearing the release once", async () => {
    const { probe, lines } = await connected();
    const cursor = (await probe.open!({ label: "walk" })) as { release(): void };
    expect(await probe.step!({ cursor, points: [{ label: "a", x: 1, y: 1.5 }, { label: "b", x: 2, y: 2.5 }] })).toBe(2);
    expect(await probe.step!({ cursor, points: [{ label: "c", x: 3, y: 3.5 }] })).toBe(3);
    cursor.release();
    cursor.release();
    await vi.waitFor(() => expect(lines).toContain("released cursor walk"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(lines.filter((line) => line.startsWith("released cursor"))).toEqual(["released cursor walk"]);
    expect(lines.filter((line) => line === "called step walk")).toHaveLength(2);
  }, 30_000);

  it("hands an outline across through its next and content and is answered it whole", async () => {
    const { probe, lines } = await connected();
    const inside = { label: "inside", depth: 1, next: null, content: [] };
    const node = { label: "root", depth: 0, next: { label: "after", depth: 0, next: null, content: [inside] }, content: [inside] };
    expect(await probe.outline!({ node })).toEqual({ root: node });
    await vi.waitFor(() => expect(lines).toEqual(expect.arrayContaining(["called outline root", "released outline"])));
  }, 30_000);

  it("rejects a call the peer refuses with its detail and fix", async () => {
    const { probe, lines } = await connected();
    expect(await probe.find!({ key: "b", keys: ["a", "b"], bytes: new Uint8Array() })).toBe("b");
    const refused = await probe.find!({ key: "z", keys: ["a"], bytes: new Uint8Array() }).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(DescribedCallError);
    expect(refused).toMatchObject({ operation: "find", status: Status.Refused, detail: "the key is not among the keys", fix: "hand a key the keys hold" });
    await vi.waitFor(() => expect(lines).toEqual(expect.arrayContaining(["called find b", "called find z", "released refusal"])));
  }, 30_000);

  it("rejects a call made once the peer was killed, and withdraws the mirror", async () => {
    const { peer, probe, id, withdrawn } = await connected();
    const exited = once(peer, "exit");
    peer.kill();
    await exited;
    await expect(probe.scalars!({ flags: 1, big: 0, delta: 0, ratio: 0, amount: 0 })).rejects.toThrow();
    await vi.waitFor(() => expect(withdrawn).toEqual([id]), { timeout: 10_000 });
  }, 30_000);
});

describe("a C caller on the marked loop whose call is served by calling back into this program", () => {
  it.each([
    ["through a call the handler makes", "staged"],
    ["through a C call the handler makes synchronously", "synchronous"],
  ])("is refused at once rather than waiting for the loop it holds, %s (spec 10.7)", async (_how, mode) => {
    const peerBundle = join(import.meta.dirname, "..", "..", "build", "tests", "b2-peer.mjs");
    await build({ entryPoints: [join(import.meta.dirname, "b2-peer.ts")], outfile: peerBundle, bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "silent" });
    let mirrored: (mirror: WireMirror) => void = () => {};
    const mirror = new Promise<WireMirror>((resolve) => (mirrored = resolve));
    const side: Wire = wire(
      {
        mirror: (offered) => {
          side.mirrored(offered.id, true);
          mirrored(offered);
        },
        withdrawn: (id) => side.forget(id),
      },
      probeContract,
    );
    const endA = endpoint();
    const secret = randomBytes(32);
    const exportA = side.listen(["probe"], endA, secret) as number;
    side.provide(exportA, "pa", "pa", new Map([["probe", { scalars: ({ flags }: { flags: number }) => ({ inverted: ~flags >>> 0, doubled: 1, negated: 2, half: 3, grown: 4 }) }]]));
    const peer = spawn(process.execPath, [peerBundle, standardLibraryPath, defaultWireAddonPath(), probeContract.library, endA, secret.toString("hex"), mode], { stdio: ["pipe", "pipe", "inherit"] });
    try {
      const endB = await new Promise<string>((resolve) => peer.stdout!.once("data", (chunk: Buffer) => resolve(chunk.toString().trim())));
      side.connect(endB, secret);
      const offered = (await mirror).capabilities[0]!;
      const standIn = bindDefinitionSynchronously(pointerAt(side.standIn(offered.entry)!), (koffi.load(probeContract.library).func(probeContract.symbol, "void *", []) as () => object)());
      const startedAt = Date.now();
      expect(() => standIn.scalars!({ flags: 7, big: 1, delta: 1, ratio: 1, amount: 1 })).toThrow(DescribedCallError);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      peer.stdin!.end();
      peer.kill();
    }
  }, 60_000);
});

function threadCount(): number {
  if (process.platform === "win32") {
    return Number(execSync(`powershell -NoProfile -Command "(Get-Process -Id ${process.pid}).Threads.Count"`).toString().trim());
  }
  if (process.platform === "darwin") {
    return execSync(`ps -M -p ${process.pid}`).toString().trim().split("\n").length - 1;
  }
  return Number(/Threads:\s+(\d+)/.exec(readFileSync("/proc/self/status", "utf8"))![1]);
}

describe("a wire's life", () => {
  it("starts a withdrawal's wait from the time of the withdrawal, however long the wire was idle", async () => {
    let endedAt = 0;
    const exporter = wire({ ended: () => (endedAt = Date.now()) }, probeContract, 1_000);
    const at = endpoint();
    const secret = randomBytes(32);
    const exportId = exporter.listen(["probe"], at, secret) as number;
    const providerId = exporter.provide(exportId, "p", "p", new Map([["probe", { scalars }]]))!;
    let mirrored: () => void = () => {};
    const mirror = new Promise<void>((resolve) => (mirrored = resolve));
    const importer: Wire = wire({ mirror: (offered) => (importer.mirrored(offered.id, true), mirrored()), withdrawn: () => {} }, probeContract);
    importer.connect(at, secret);
    await mirror;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const withdrawnAt = Date.now();
    void exporter.withdraw(providerId);
    await vi.waitFor(() => expect(endedAt).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });
    expect(endedAt - withdrawnAt).toBeGreaterThanOrEqual(800);
  }, 30_000);

  it("frees a wire left open when its worker ends, so terminated workers leave no threads behind", async () => {
    const workerBundle = join(import.meta.dirname, "..", "..", "build", "tests", "wire-worker.mjs");
    await build({ entryPoints: [join(import.meta.dirname, "wire-worker.ts")], outfile: workerBundle, bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "silent" });
    const workerData = { standardPath: standardLibraryPath, addonPath: defaultWireAddonPath(), probePath: probeContract.library };
    const counts: number[] = [];
    for (let round = 0; round < 5; round++) {
      const worker = new Worker(workerBundle, { workerData });
      await new Promise((resolve, reject) => worker.once("message", resolve).once("error", reject));
      await worker.terminate();
      await new Promise((resolve) => setTimeout(resolve, 500));
      counts.push(threadCount());
    }
    expect(counts[4]! - counts[1]!).toBeLessThanOrEqual(2);
  }, 120_000);

  it("survives a worker that alone loaded the addon ending while its teardown still runs", async () => {
    const bundles = join(import.meta.dirname, "..", "..", "build", "tests");
    const workerBundle = join(bundles, "wire-worker.mjs");
    const mainBundle = join(bundles, "worker-only.mjs");
    for (const [entry, outfile] of [["wire-worker.ts", workerBundle], ["worker-only.ts", mainBundle]] as const) {
      await build({ entryPoints: [join(import.meta.dirname, entry)], outfile, bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "silent" });
    }
    const child = spawn(process.execPath, [mainBundle, workerBundle, standardLibraryPath, defaultWireAddonPath(), probeContract.library], { stdio: ["ignore", "pipe", "inherit"] });
    let printed = "";
    child.stdout!.on("data", (chunk: Buffer) => (printed += chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    expect({ code, printed: printed.includes("ended") }).toEqual({ code: 0, printed: true });
  }, 120_000);
});

