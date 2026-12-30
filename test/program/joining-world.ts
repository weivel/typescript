import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import koffi from "koffi";
import { afterEach, expect, vi } from "vitest";
import { DescribedCallError, Host, type BoundDefinition } from "../../src/host/index.ts";
import type { PublishedContract } from "../../src/context/index.ts";
import { EdgeSource, Status } from "../../src/core/index.ts";
import { startHost, type RunningHost } from "../../src/program/index.ts";
import { loadDeclaredLibrary } from "../../src/program/libraries.ts";
import type { HostOutcome, PlannedExport, PlannedImport } from "../../src/program/model.ts";
import { loadWireAddon, type WireAddon, type WireAddonModule } from "../../src/program/wire/addon.ts";
import { HostProvider } from "../../src/program/provider.ts";
import { EngineOutcome } from "../../src/program/wire/records.ts";
import { Wire } from "../../src/program/wire/wire.ts";
import { HostMode } from "../../src/standard/index.ts";
import { recordingLogger, type RecordingLogger } from "../context/world.ts";
import { coreLibraryPath } from "../real-core.ts";
import { realStandard, standardLibraryPath } from "../real-standard.ts";
import { fillsAnEndpoint } from "./busy-endpoint.ts";
import { stubHostCopy, stubHostDirectory, stubHostLibraryPath, temporaryDirectory } from "./world.ts";

export const JoinState = { Connecting: 1, Listed: 2, NotOpened: 3, Ended: 4 } as const;
export const JoinWhy = { NoEndpoint: 1, OtherUser: 2, NotTrusted: 3, TooLate: 4, Closed: 5, Broken: 6, NoResources: 7, OtherVersion: 8 } as const;

export const relay = "stub-host.relay";
/** Long enough for anything that is going to happen to have happened. */
export const quietMilliseconds = 300;
/** What nothing on the loop may be held up for. */
export const stillMilliseconds = 1000;
const boundMilliseconds = 20_000;

const windows = process.platform === "win32";
export const secretText = "a-secret-of-the-tests-of-thirty-two-bytes-or-more";
export const anotherSecret = "another-secret-that-is-thirty-two-bytes-long";

export function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Waits until `holds` answers something, and answers it. */
export async function within<Answer>(what: string, holds: () => Answer | undefined | false): Promise<Answer> {
  const until = Date.now() + boundMilliseconds;
  for (;;) {
    const answer = holds();
    if (answer !== undefined && answer !== false) {
      return answer;
    }
    if (Date.now() > until) {
      throw new Error(`${what} did not happen within ${boundMilliseconds} ms`);
    }
    await sleep(5);
  }
}

export interface JoinAnswered {
  readonly id: number | bigint;
  readonly endpoint?: string;
  readonly secret?: Uint8Array;
}

export interface Told {
  readonly id: number | bigint;
  readonly state: number;
  readonly why: number;
  readonly was_listed: number;
  readonly detail: string | null;
  readonly capabilities: readonly string[];
  readonly at: number;
  readonly ticksBefore: number;
}

/** A provider of `weivel.host` whose ticks answer the joins a test queued, and which notes every call made of it. */
export class JoiningHost {
  readonly told: Told[] = [];
  readonly calls: string[] = [];
  readonly exports: PlannedExport[] = [];
  readonly imports: PlannedImport[] = [];
  /** How long after one tick the next is, 0 for none. */
  tickEvery = 10;
  ticks = 0;
  longestTickGap = 0;
  servesJoined = true;
  refusesToStop = false;
  /** The state at whose `joined` the provider refuses. */
  refusesAt: number | undefined;
  asJoinsAreAnswered: () => void = () => {};
  asAStateIsTold: (told: Told) => void | Promise<void> = () => {};
  #queued: JoinAnswered[] = [];
  #lastTickAt = 0;
  #running = 0;
  #plugin: { directory: string; manifest: string; entry: string } | undefined;

  /** Has the next tick answer a join; the secret is the bytes the program is handed, so a test sees what becomes of them. */
  joins(id: number | bigint, endpoint: string | undefined, secret: string | Uint8Array | null = secretText): Uint8Array | undefined {
    const bytes = typeof secret === "string" ? new Uint8Array(Buffer.from(secret)) : (secret ?? undefined);
    this.#queued.push({ id, ...(endpoint === undefined ? {} : { endpoint }), ...(bytes === undefined ? {} : { secret: bytes }) });
    return bytes;
  }

  hears(id: number | bigint, state: number): Promise<Told> {
    return within(`the state ${state} of the join ${id}`, () => this.was(id, state));
  }

  was(id: number | bigint, state: number): Told | undefined {
    return this.told.find((told) => told.id === id && told.state === state);
  }

  plansThePlugin(plugin: { directory: string; manifest: string; entry: string }): void {
    this.#plugin = plugin;
  }

  /** The object the host library's `weivel.host` is bound as. */
  bound(): object {
    const operations: Record<string, (input: never) => unknown> = {
      start: () => ({
        mode: HostMode.Serve,
        libraries: [{ binary: stubHostLibraryPath, declaration: join(stubHostDirectory, planned.declaration) }],
        plugins: this.#plugin === undefined ? [] : [this.#plugin],
        exports: this.exports,
        imports: this.imports,
      }),
      started: ({ outcomes }: { outcomes: readonly HostOutcome[] }) => expect(outcomes[0]?.detail ?? "").toBe(""),
      tick: () => this.#tick(),
      stop: () => this.#stop(),
      ...(this.servesJoined ? { joined: ({ change }: { change: Omit<Told, "at" | "ticksBefore"> }) => this.#joined(change) } : {}),
    };
    return Object.fromEntries(Object.entries(operations).map(([name, operation]) => [name, (input: never) => this.#alone(name, operation, input)]));
  }

  async #alone(name: string, operation: (input: never) => unknown, input: never): Promise<unknown> {
    expect(this.#running, `${name} is called during another call`).toBe(0);
    this.#running++;
    this.calls.push(name);
    try {
      return await operation(input);
    } finally {
      this.#running--;
    }
  }

  #stop(): number {
    if (this.refusesToStop) {
      throw new DescribedCallError("stop", Status.Refused, "the test's provider will not stop", null);
    }
    return 0;
  }

  #tick(): object {
    const now = Date.now();
    this.longestTickGap = Math.max(this.longestTickGap, this.#lastTickAt === 0 ? 0 : now - this.#lastTickAt);
    this.#lastTickAt = now;
    this.ticks++;
    const joins = this.#queued.splice(0);
    if (joins.length > 0) {
      this.asJoinsAreAnswered();
    }
    return { has_next: this.tickEvery === 0 ? 0 : 1, next: now + this.tickEvery, joins };
  }

  async #joined(change: Omit<Told, "at" | "ticksBefore">): Promise<void> {
    const told = { ...change, at: performance.now(), ticksBefore: this.ticks };
    this.told.push(told);
    await this.asAStateIsTold(told);
    if (this.refusesAt === change.state) {
      throw new DescribedCallError("joined", Status.Refused, "the test's provider will not run on", null);
    }
  }
}

/** The declaration the joining run's contracts are read from. */
export const planned = { declaration: "library-publishes-the-relay.json" };

interface Relay {
  greet(inputs: { name: string }): Promise<{ text: string }>;
  count(inputs: { from: number; to: number }): Promise<object>;
  next(inputs: { run: object }): Promise<{ value: number; ended: number }>;
}

/** What the plugin of the joining run tells the test: a `+` for each relay it heard join and a `-` for each that left. */
interface Watching {
  watched: string;
  relays: Relay[];
  publishesWithoutEnd: boolean;
}

export const watching = ((globalThis as Record<symbol, unknown>)[Symbol.for("weivel.joining-test")] = { watched: "", relays: [], publishesWithoutEnd: false } as Watching);

const watcherSource = `
const watching = globalThis[Symbol.for("weivel.joining-test")];
export default {
  activate(context) {
    context.capabilities.watch({ id: "${relay}" }, (relay, change) => {
      if (change === "provide") {
        watching.watched += "+";
        watching.relays.push(relay);
      } else {
        watching.watched += "-";
        watching.relays = watching.relays.filter((left) => left !== relay);
      }
    });
    if (watching.publishesWithoutEnd) {
      const events = context.services.get(context.service("weivel.events"));
      events.subscribe("beta.again", () => events.publish("beta.again"));
      events.publish("beta.again");
    }
  },
};
`;

function laysOutTheWatcher(): { directory: string; manifest: string; entry: string } {
  const directory = temporaryDirectory();
  const manifest = {
    contracts: { "weivel.typescript": 1, "weivel.events": 1, [relay]: 1 },
    importName: "beta",
    language: "typescript",
    entry: "entry.mjs",
    services: { provides: [], consumes: ["weivel.events"] },
    events: { publishes: ["beta.again"], subscribes: ["beta.again"] },
    capabilities: { consumes: [relay] },
  };
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(directory, "entry.mjs"), watcherSource);
  return { directory, manifest: join(directory, "manifest.json"), entry: join(directory, "entry.mjs") };
}

export async function greets(from: string): Promise<void> {
  expect((await watching.relays[0]?.greet({ name: "beta" }))?.text).toBe(`hello beta from ${from}`);
}

export function watches(watched: string): Promise<true> {
  return within(`the plugin watching ${watched}`, () => watching.watched === watched);
}

export interface JoiningRun extends RecordingLogger {
  readonly host: JoiningHost;
  readonly running: RunningHost;
  /** Requests the stop and waits for the run's end, whose last call has to be `stop`. */
  stops(): Promise<void>;
  /** Waits for a run that ends by itself. */
  ends(): Promise<void>;
  says(text: string): boolean;
}

export interface StartOptions {
  readonly signal?: AbortSignal;
  readonly asALineIsLogged?: (message: string) => void;
}

export async function starts(host: JoiningHost, { signal, asALineIsLogged = () => {} }: StartOptions = {}): Promise<JoiningRun> {
  const log = recordingLogger();
  const { of } = HostProvider;
  vi.spyOn(HostProvider, "of").mockImplementationOnce((library, id) => of({ ...library, described: new Map([[id, host.bound() as BoundDefinition]]) }, id));
  host.plansThePlugin(laysOutTheWatcher());
  const heard =
    (level: "debug" | "info" | "warn" | "error") =>
    (message: string): void => {
      log.logger[level](message);
      asALineIsLogged(message);
    };
  const running = await startHost({
    hostLibraryPath: stubHostCopy(JSON.parse(readFileSync(join(stubHostDirectory, "library-serves-no-scope.json"), "utf8"))),
    coreLibraryPath,
    standardLibraryPath,
    wireAddonPath: joiningAddonPath(),
    log: { debug: heard("debug"), info: heard("info"), warn: heard("warn"), error: heard("error") },
    ...(signal === undefined ? {} : { signal }),
  });
  runs.push(running);
  const ends = async (): Promise<void> => {
    expect(await running.ended).toBe(0);
    const calls = host.calls.length;
    await sleep(20);
    expect(host.calls.at(-1)).toBe("stop");
    expect(host.calls.length).toBe(calls);
    expect(host.calls.filter((call) => call === "stop")).toHaveLength(1);
  };
  return {
    ...log,
    host,
    running,
    ends,
    stops: () => {
      void running.stop();
      return ends();
    },
    says: (text) => log.entries.some((entry) => entry.message.includes(text)),
  };
}

const runs: RunningHost[] = [];
const exporters: Exporter[] = [];
const closings: (() => unknown)[] = [];

afterEach(async () => {
  await Promise.all(runs.splice(0).map((running) => running.stop()));
  exporters.splice(0).forEach((exporter) => exporter.stops());
  for (const close of closings.splice(0)) {
    await close();
  }
  servesTheRun(addon);
  planned.declaration = "library-publishes-the-relay.json";
  Object.assign(watching, { watched: "", relays: [], publishesWithoutEnd: false });
});

/** An endpoint nobody listens at, in a directory of its own where one is needed. */
export function endpoint(): string {
  const name = randomBytes(6).toString("hex");
  if (windows) {
    return `\\\\.\\pipe\\weivel-joining-${name}`;
  }
  return join(mkdtempSync(join(temporaryDirectory(), "e")), "e");
}

/** An endpoint others than this user can reach, where the platform lets a test without a second user make one. */
export function reachableEndpoint(): string {
  const directory = join(temporaryDirectory(), "reached");
  mkdirSync(directory);
  chmodSync(directory, 0o755);
  return join(directory, "e");
}

let contract: PublishedContract | undefined;

function relayContract(): PublishedContract {
  contract ??= loadDeclaredLibrary(Host.create({ edgeSource: EdgeSource.Capabilities, coreLibraryPath, contractsReader: realStandard() }), realStandard(), stubHostLibraryPath, join(stubHostDirectory, "library-publishes-the-relay.json")).contracts.get(relay)!;
  return contract;
}

function relayOf(plugin: string): object {
  return {
    greet: ({ name }: { name: string }) => ({ text: `hello ${name} from ${plugin}` }),
    count: ({ from, to }: { from: number; to: number }) => ({ at: from, to }),
    next: ({ run }: { run: { at: number; to: number } }) => (run.at < run.to ? { value: run.at++, ended: 0 } : { value: 0, ended: 1 }),
    release_run: () => {},
  };
}

const addon = loadWireAddon();
const joiningAddon = Symbol.for("weivel.joining-test.addon");
servesTheRun(addon);

/** Has the joining run's wire be what `change` makes of the one the addon opens. */
export function opensTheRunsWireAs(change: (opened: WireAddon) => WireAddon): void {
  const open: WireAddonModule["open"] = (...given) => change(addon.open(...given));
  servesTheRun(Object.create(addon, { open: { value: open } }) as WireAddonModule);
}

function servesTheRun(served: WireAddonModule): void {
  (globalThis as Record<symbol, unknown>)[joiningAddon] = served;
}

/** The path the joining run loads its addon from: a module that answers what the test serves it. */
function joiningAddonPath(): string {
  const path = join(temporaryDirectory(), "addon.cjs");
  writeFileSync(path, `module.exports = globalThis[Symbol.for(${JSON.stringify(joiningAddon.description)})];`);
  return path;
}

/** Another program's export of the relay, here a wire of its own on this loop, each plugin providing it once. */
export class Exporter {
  readonly endpoint = endpoint();
  readonly #wire: Wire;
  readonly #export: number;
  readonly #providers = new Map<string, number>();

  constructor(...plugins: string[]) {
    const { description, pointer } = relayContract();
    this.#wire = new Wire(addon, realStandard(), {});
    this.#wire.contract(relay, description!, koffi.address(pointer!));
    this.#export = this.#wire.listen([relay], this.endpoint, new Uint8Array(Buffer.from(secretText))) as number;
    expect(this.#export).toBeTypeOf("number");
    plugins.forEach((plugin) => this.provides(plugin));
    exporters.push(this);
  }

  provides(plugin: string): void {
    this.#providers.set(plugin, this.#wire.provide(this.#export, plugin, plugin, new Map([[relay, relayOf(plugin)]]))!);
  }

  /** How many programs are connected to it. */
  get connected(): number {
    return this.#wire.accepted(this.#export).length;
  }

  withdraws(plugin: string): void {
    void this.#wire.withdraw(this.#providers.get(plugin)!);
  }

  /** The program ends, and its connections with it. */
  stops(): void {
    this.#wire.close();
  }
}

/** Another program that imports what is served at `at`, connected once this settles. */
export async function connectsTo(at: string): Promise<void> {
  const wire = new Wire(addon, realStandard(), {});
  closings.push(() => wire.close());
  expect(await wire.connect(at, new Uint8Array(Buffer.from(secretText)))).toMatchObject({ outcome: EngineOutcome.Done });
}

/** What the process hears uncaught while `body` runs, each named by its kind. */
export async function uncaughtDuring(body: () => Promise<void>, asItIsHeard: () => void = () => {}): Promise<string[]> {
  const heard: string[] = [];
  const kinds = ["uncaughtException", "unhandledRejection"] as const;
  const restores = kinds.map((kind) => {
    const listeners = process.rawListeners(kind) as NodeJS.UncaughtExceptionListener[];
    const note = (error: Error): void => {
      heard.push(`${kind}: ${error.message}`);
      asItIsHeard();
    };
    process.removeAllListeners(kind);
    process.on(kind as "uncaughtException", note);
    return () => {
      process.off(kind, note);
      listeners.forEach((listener) => process.on(kind as "uncaughtException", listener));
    };
  });
  try {
    await body();
    await sleep(50);
    return heard;
  } finally {
    restores.forEach((restore) => restore());
  }
}

/** An endpoint whose listener takes nobody more, so a connect waits there. */
export async function busyEndpoint(): Promise<string> {
  const at = endpoint();
  const { stops } = await fillsAnEndpoint(at);
  closings.push(stops);
  return at;
}

const headerSize = 24;
const mismatchStep = 5;
const mismatchOfVersion = 1;

/** A listener answering each connection's first frame as a program of a later version of the wire does. */
export async function endpointOfAnotherVersion(): Promise<string> {
  const at = endpoint();
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.once("data", (challenge: Buffer) => {
      const answer = Buffer.alloc(headerSize + 12);
      challenge.copy(answer, 0, 0, headerSize);
      answer.writeUInt32LE(answer.length - 4, 0);
      answer.writeUInt32LE(mismatchStep, headerSize);
      answer.writeUInt32LE(mismatchOfVersion, headerSize + 4);
      answer.writeUInt32LE(6, headerSize + 8);
      socket.write(answer);
    });
  });
  await new Promise<void>((resolve) => server.listen(at, resolve));
  closings.push(() => {
    sockets.forEach((socket) => socket.destroy());
    return new Promise((resolve) => server.close(resolve));
  });
  return at;
}
