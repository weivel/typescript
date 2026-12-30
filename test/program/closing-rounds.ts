/**
 * Closes wires and `@blocking` pools in the middle of what runs through them, round after round, in one process: calls
 * waiting, being served and just answered, cursors stepped while they are released, a wire closed by the handler it is
 * serving, and pool calls still in C. Prints what the rounds left once everything was collected, as one line of JSON.
 *
 * node|bun <this, bundled> <standard> <addon> <probe> <probe peer> <rounds> [seed]
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import koffi from "koffi";
import { readDescription } from "../../src/host/description/reader.ts";
import { loadWireAddon } from "../../src/program/wire/addon.ts";
import { EngineOutcome } from "../../src/program/wire/records.ts";
import { Wire, type WireMirror } from "../../src/program/wire/wire.ts";
import { loadStandard } from "../../src/standard/index.ts";

const [standardPath, addonPath, probePath, peerPath, roundCount, givenSeed] = process.argv.slice(2) as [string, string, string, string, string, string | undefined];
const windows = process.platform === "win32";
const rounds = Number(roundCount);
let seed = Number(givenSeed ?? 1);

/** A number below `limit`, the same ones for the same seed, so a round that failed can be run again. */
function pick(limit: number): number {
  seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
  return (seed >>> 8) % limit;
}

const bun = (globalThis as { Bun?: { gc(force: boolean): void } }).Bun;
if (bun === undefined) {
  setFlagsFromString("--expose_gc");
}
const collect: () => void = bun === undefined ? (runInNewContext("gc") as () => void) : () => bun.gc(true);
const after = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

const standard = loadStandard(standardPath);
const addon = loadWireAddon(addonPath);
const pointer = (koffi.load(probePath).func("wire_probe_description", "void *", []) as () => object)();
const description = readDescription(pointer);
const directory = windows ? "" : mkdtempSync("/tmp/weivel-closing-");
const opened: WeakRef<Wire>[] = [];
const peers = new Set<ChildProcess>();
const given = { flags: 5, big: 4, delta: -7, ratio: 9, amount: 2 };
const answered = { inverted: 1, doubled: 8, negated: 7, half: 4.5, grown: 3 };
const failures: string[] = [];
type Probe = Record<string, (inputs: object) => Promise<unknown>>;

function endpoint(): string {
  const name = randomBytes(6).toString("hex");
  return windows ? `\\\\.\\pipe\\weivel-closing-${name}` : join(directory, name);
}

function wireWith(listener: ConstructorParameters<typeof Wire>[2]): Wire {
  const made = new Wire(addon, standard, listener);
  made.contract("wire.probe", description, koffi.address(pointer));
  opened.push(new WeakRef(made));
  return made;
}

/** An importer of whatever serves at `at`, its mirror of the probe once that is offered. */
function importerOf(at: string, secret: Buffer): { importer: Wire; probe: Promise<Probe>; connected: Promise<boolean> } {
  let mirrored: (mirror: WireMirror) => void = () => {};
  const mirror = new Promise<WireMirror>((resolve) => (mirrored = resolve));
  const importer: Wire = wireWith({
    mirror: (offered) => {
      importer.mirrored(offered.id, true);
      mirrored(offered);
    },
    withdrawn: (id) => importer.forget(id),
  });
  const connected = Promise.resolve(importer.connect(at, secret)).then((answer) => answer?.outcome === EngineOutcome.Done);
  return { importer, connected, probe: mirror.then((offered) => offered.capabilities[0]!.implementation as Probe) };
}

/** Every way a round waits before it closes: not at all, for the next turns of the loop, or for some milliseconds. */
async function moment(): Promise<void> {
  const way = pick(5);
  if (way === 1) {
    await Promise.resolve();
  } else if (way === 2) {
    await new Promise((resolve) => setImmediate(resolve));
  } else if (way > 2) {
    await after(pick(way === 3 ? 2 : 8));
  }
}

function makeCalls(probe: Probe): Promise<unknown>[] {
  const calls: Promise<unknown>[] = [];
  for (let call = pick(20) + 1; call > 0; call--) {
    calls.push(
      pick(4) === 0
        ? probe.open!({ label: `c${call}` }).then(async (cursor) => {
            const stepped = probe.step!({ cursor, points: [{ label: "a", x: 1, y: 1.5 }] });
            (cursor as { release(): void }).release();
            return stepped;
          })
        : probe.scalars!(given),
    );
  }
  return calls;
}

/** What a call may end as: answered as asked, or refused, never anything else. */
async function settle(calls: Promise<unknown>[]): Promise<void> {
  for (const ended of await Promise.allSettled(calls)) {
    const right =
      ended.status === "rejected"
        ? ended.reason instanceof Error
        : typeof ended.value === "number" || (ended.value as { negated?: number }).negated === 7;
    if (!right) {
      failures.push(`a call ended as ${JSON.stringify(ended)}`);
    }
  }
}

async function closeBetweenPrograms(): Promise<void> {
  const exporter = wireWith({});
  let importer: Wire | undefined;
  const closers = [() => exporter.close(), () => importer?.close()];
  const closedByHandler = pick(4) === 0;
  const serve = async (answer: unknown): Promise<unknown> => {
    if (closedByHandler) {
      closers[pick(2)]!();
    }
    await moment();
    return answer;
  };
  const provider = { scalars: () => serve(answered), open: () => serve({ cursor: true }), step: () => serve(1), release_cursor: () => {} };
  const at = endpoint();
  const secret = randomBytes(32);
  const exportId = exporter.listen(["wire.probe"], at, secret) as number;
  exporter.provide(exportId, "p", "p", new Map([["wire.probe", provider]]));
  const imported = importerOf(at, secret);
  importer = imported.importer;
  if (pick(10) === 0) {
    closers[pick(2)]!();
  } else {
    const settling = settle(makeCalls(await imported.probe));
    await moment();
    if (pick(2) === 0) {
      closers.reverse();
    }
    closers[0]!();
    await moment();
    closers[1]!();
    await settling;
  }
  closers.forEach((close) => close());
}

/** A C program serving the probe to the first that connects, and an importer connected to it, tried until it listens. */
async function connectedToAPeer(): Promise<{ peer: ChildProcess; importer: Wire; probe: Promise<Probe> }> {
  const at = endpoint();
  const secret = randomBytes(32);
  const peer = spawn(peerPath, ["serve-probe", at], { env: { ...process.env, WEIVEL_BENCHMARK_CROSS_PROCESS_SECRET: secret.toString("hex") }, stdio: "ignore", windowsHide: true });
  peers.add(peer);
  for (let attempt = 0; attempt < 500; attempt++) {
    const { importer, connected, probe } = importerOf(at, secret);
    if (await connected) {
      return { peer, importer, probe };
    }
    importer.close();
    await after(10);
  }
  throw new Error("the peer never listened");
}

/** Closes the importer of a C program, which half the time was killed a moment before. */
async function closeBesideAPeer(): Promise<void> {
  const { peer, importer, probe } = await connectedToAPeer();
  const settling = settle(makeCalls(await probe));
  await moment();
  if (pick(2) === 0) {
    peer.kill();
    await moment();
  }
  importer.close();
  await settling;
  peer.kill();
  peers.delete(peer);
}

/** Closed inside a synchronous C call made within a SERVE, so what the call may read goes only once it left. */
function closeInsideASynchronousCall(): void {
  const tables = standard.wireTables(addon.engineVersion)!;
  const wire = addon.open(tables.engine, tables.pump, tables.pool, tables.refusalRelease, new ArrayBuffer(4096), new ArrayBuffer(65536), () => {});
  const previous = wire.enterServe(1);
  wire.close();
  wire.close();
  wire.leaveServe(previous);
  wire.setStaging(new ArrayBuffer(8192));
  wire.setRecords(new ArrayBuffer(8192));
  if (wire.call(1, 0, 16, 0) >= 0 || wire.answer(1, 0, 16) === 0) {
    failures.push("a closed wire took a call");
  }
}

/** A C function that waits for its first argument's milliseconds and answers 0, in the place of the standard's invoke. */
const waits = koffi.address(windows ? koffi.load("kernel32.dll").symbol("SleepEx", "uint8_t") : koffi.load(process.platform === "darwin" ? "libc.dylib" : "libc.so.6").symbol("usleep", "uint8_t"));
const unit = windows ? 1 : 1000;

async function closeAPool(): Promise<void> {
  const pool = addon.blockingPool(standard.wireTables(addon.engineVersion)!.pool, waits);
  const call = async (milliseconds: number): Promise<number> => {
    const memory = pool.openMemory();
    try {
      return await pool.call(BigInt(milliseconds * unit), 0n, 0, new DataView(new ArrayBuffer(0)), [], memory);
    } finally {
      pool.freeMemory(memory);
    }
  };
  const calls = Array.from({ length: pick(12) + 1 }, () => call(pick(12)));
  await moment();
  pool.close();
  pool.close();
  const late = call(0).then(() => "answered", () => "refused");
  for (const ended of await Promise.allSettled(calls)) {
    if (ended.status !== "fulfilled" || ended.value !== 0) {
      failures.push(`a pool call ended as ${JSON.stringify(ended)}`);
    }
  }
  if ((await late) !== "refused") {
    failures.push("a closed pool took a call");
  }
}

function threadCount(): number {
  if (windows) {
    return Number(execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${process.pid}).Threads.Count`]).toString().trim());
  }
  if (process.platform === "darwin") {
    return execFileSync("ps", ["-M", "-p", String(process.pid)]).toString().trim().split("\n").length - 1;
  }
  return Number(/Threads:\s+(\d+)/.exec(readFileSync("/proc/self/status", "utf8"))![1]);
}

const wiresLeft = (): number => opened.filter((wire) => wire.deref() !== undefined).length;

/** @implNote Bun's collector takes what is on the stack for references, so it lets go of the last wires only some turns later. */
async function settled(): Promise<{ wires: number; threads: number; megabytes: number }> {
  for (let turn = 0; turn < 10 || (turn < 200 && wiresLeft() > 2); turn++) {
    collect();
    await after(50);
  }
  return { wires: wiresLeft(), threads: threadCount(), megabytes: Math.round(process.memoryUsage().rss / 1_048_576) };
}

async function runRounds(count: number): Promise<void> {
  for (let round = 0; round < count; round++) {
    const way = pick(10);
    await (way < 6 ? closeBetweenPrograms() : way === 6 ? closeBesideAPeer() : way < 9 ? closeAPool() : closeInsideASynchronousCall());
    if (round % 10 === 0) {
      collect();
    }
  }
}

process.once("exit", () => peers.forEach((peer) => peer.kill()));
await runRounds(20);
const before = await settled();
await runRounds(rounds);
const left = await settled();
if (directory !== "") {
  rmSync(directory, { recursive: true, force: true });
}
process.stdout.write(`${JSON.stringify({ rounds, before, left, failures: failures.slice(0, 5) })}\n`, () => process.exit(failures.length === 0 ? 0 : 1));
