import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Host, isHostDestroyed } from "../../src/host/index.ts";
import type { ConnectAnswer, WireAddon } from "../../src/program/wire/addon.ts";
import { EngineOutcome } from "../../src/program/wire/records.ts";
import {
  anotherSecret,
  busyEndpoint,
  connectsTo,
  endpoint,
  endpointOfAnotherVersion,
  Exporter,
  greets,
  JoiningHost,
  JoinState,
  JoinWhy,
  opensTheRunsWireAs,
  planned as declared,
  quietMilliseconds,
  reachableEndpoint,
  relay,
  secretText,
  sleep,
  starts,
  stillMilliseconds,
  uncaughtDuring,
  watches,
  watching,
  within,
} from "./joining-world.ts";
import { failedRunExit } from "../../src/program/index.ts";
import { hostTestTimeout } from "./world.ts";

const { Connecting, Listed, NotOpened, Ended } = JoinState;

vi.setConfig({ testTimeout: hostTestTimeout });

afterEach(() => {
  vi.restoreAllMocks();
});

/** Has the joining run's connects answer only once `held` settled. */
function holdsEachConnect(held: () => Promise<void>): void {
  opensTheRunsWireAs((opened) => {
    const connect = opened.connect;
    return Object.assign(opened, { connect: (...given: Parameters<WireAddon["connect"]>) => connect(...given)?.then((answer) => held().then(() => answer)) });
  });
}

/** Has the connects of the joining run find no thread, as many as `refused` says. */
function refusesThreads(refused: number): void {
  opensTheRunsWireAs((opened) => {
    const connect = opened.connect;
    return Object.assign(opened, { connect: (...given: Parameters<WireAddon["connect"]>) => (refused-- > 0 ? undefined : connect(...given)) });
  });
}

/** A gate a test opens; what waits at it goes on then. */
function gate(): { readonly passed: Promise<void>; opens(): void } {
  let opens = (): void => {};
  const passed = new Promise<void>((resolve) => (opens = resolve));
  return { passed, opens };
}

/** Has each mirror of `importName` hear how its activation ended only once `held` settled. */
function holdsTheActivation(importName: string, held: Promise<void>): void {
  const activate = Host.prototype.activate;
  vi.spyOn(Host.prototype, "activate").mockImplementation(function (this: Host, plugins, ...rest) {
    const started = activate.call(this, plugins, ...rest);
    const isHeld = plugins.some((plugin) => this.plugin(plugin)?.manifest.importName === importName);
    return isHeld && !isHostDestroyed(started) && started.outcomes !== undefined ? { ...started, outcomes: started.outcomes.then((outcomes) => held.then(() => outcomes)) } : started;
  });
}

/** Has each release of a plugin named `importName` finish only once `held` settled. */
function holdsTheRelease(importName: string, held: Promise<void>): void {
  const release = Host.prototype.release;
  vi.spyOn(Host.prototype, "release").mockImplementation(async function (this: Host, plugin) {
    if (this.plugin(plugin)?.manifest.importName === importName) {
      await held;
    }
    return release.call(this, plugin);
  });
}

/** Has each mirror of `importName` come out of its activation as one that failed. */
function failsTheActivation(importName: string): void {
  const activate = Host.prototype.activate;
  vi.spyOn(Host.prototype, "activate").mockImplementation(function (this: Host, plugins, ...rest) {
    const started = activate.call(this, plugins, ...rest);
    const fails = plugins.some((plugin) => this.plugin(plugin)?.manifest.importName === importName);
    return fails && !isHostDestroyed(started) && started.outcomes !== undefined
      ? { ...started, outcomes: started.outcomes.then((outcomes) => outcomes.map((outcome) => ({ ...outcome, state: "failed" as const }))) }
      : started;
  });
}

/** Has each release of a plugin named `importName` reject once it is released. */
function failsTheRelease(importName: string): void {
  const release = Host.prototype.release;
  vi.spyOn(Host.prototype, "release").mockImplementation(async function (this: Host, plugin) {
    const fails = this.plugin(plugin)?.manifest.importName === importName;
    const released = await release.call(this, plugin);
    if (fails) {
      throw new Error("the invented release failed");
    }
    return released;
  });
}

/** A log that has no room for a line holding `text`. */
function isFullAt(text: string): (message: string) => void {
  return (message) => {
    if (message.includes(text)) {
      throw new Error(`the log is full: ${message}`);
    }
  };
}

describe("a join of a running program", () => {
  it("is connected while the run serves, its mirrors watched, and its end told once the other program closed", async () => {
    const from = new Exporter("alpha");
    const run = await starts(new JoiningHost());
    run.host.joins(1, from.endpoint);
    expect(await run.host.hears(1, Connecting)).toMatchObject({ why: 0, was_listed: 0, capabilities: [] });
    expect(await run.host.hears(1, Listed)).toMatchObject({ why: 0, was_listed: 0, capabilities: [relay] });
    await watches("+");
    await greets("alpha");
    from.stops();
    expect(await run.host.hears(1, Ended)).toMatchObject({ why: JoinWhy.Closed, was_listed: 1 });
    expect(watching.watched).toBe("+-");
    expect(run.host.told).toHaveLength(3);
    expect(run.says("The import from")).toBe(false);
    await run.stops();
  });

  it("is followed by a tick after each round of states told, and by none without one", async () => {
    const from = new Exporter("alpha");
    const host = new JoiningHost();
    host.tickEvery = 0;
    host.joins(1, from.endpoint);
    const run = await starts(host);
    expect((await host.hears(1, Connecting)).ticksBefore).toBe(1);
    expect((await host.hears(1, Listed)).ticksBefore).toBe(2);
    await sleep(quietMilliseconds);
    expect(host.ticks).toBe(3);
    from.stops();
    expect((await host.hears(1, Ended)).ticksBefore).toBe(3);
    await sleep(quietMilliseconds);
    expect(host.ticks).toBe(4);
    await run.stops();
  });

  it("stands beside an import of the plan, which is told nothing", async () => {
    const planned = new Exporter("alpha");
    const late = new Exporter("gamma");
    const host = new JoiningHost();
    const secret = new Uint8Array(Buffer.from("a-secret-of-the-tests-of-thirty-two-bytes-or-more"));
    host.imports.push({ endpoint: planned.endpoint, secret });
    const run = await starts(host);
    expect(secret.every((byte) => byte === 0)).toBe(true);
    host.joins(1, late.endpoint);
    await host.hears(1, Listed);
    await watches("+");
    planned.stops();
    await watches("+-");
    expect(host.told).toHaveLength(2);
    await greets("gamma");
    await run.stops();
  });

  it("listed ends with the run's stop, which tells nothing", async () => {
    const from = new Exporter("alpha");
    const run = await starts(new JoiningHost());
    run.host.joins(1, from.endpoint);
    await run.host.hears(1, Listed);
    expect(from.connected).toBe(1);
    await run.stops();
    expect(run.host.told).toHaveLength(2);
    await within("the connection's end", () => from.connected === 0);
  });

  it("takes a 64-bit id beside a small one and tells it as it was given", async () => {
    const large = 2n ** 63n;
    const run = await starts(new JoiningHost());
    run.host.joins(large, endpoint());
    expect((await run.host.hears(large, Ended)).why).toBe(JoinWhy.NoEndpoint);
    await run.stops();
  });
});

describe("a connect that waits", () => {
  it("at a busy endpoint holds up neither a stream nor a tick, and ends as too late", async () => {
    const from = new Exporter("alpha");
    const busy = await busyEndpoint();
    const run = await starts(new JoiningHost());
    run.host.joins(1, from.endpoint);
    await run.host.hears(1, Listed);
    await watches("+");
    const streaming = { ends: false, read: 0, longest: 0 };
    const stream = (async () => {
      const opened = watching.relays[0]!;
      const counts = await opened.count({ from: 0, to: 2 ** 30 });
      while (!streaming.ends) {
        const before = performance.now();
        await opened.next({ run: counts });
        streaming.read++;
        streaming.longest = Math.max(streaming.longest, performance.now() - before);
        await sleep(1);
      }
      (counts as { release(): void }).release();
    })();
    run.host.longestTickGap = 0;
    run.host.joins(2, busy);
    const taken = await run.host.hears(2, Connecting);
    const told = await run.host.hears(2, Ended);
    streaming.ends = true;
    await stream;
    expect(told).toMatchObject({ why: JoinWhy.TooLate, was_listed: 0, detail: expect.stringMatching(/./) });
    expect(told.at - taken.at).toBeGreaterThan(stillMilliseconds);
    expect(told.ticksBefore).toBeGreaterThan(taken.ticksBefore + 10);
    expect(streaming.read).toBeGreaterThan(10);
    expect(streaming.longest).toBeLessThan(stillMilliseconds);
    expect(run.host.longestTickGap).toBeLessThan(stillMilliseconds);
    await run.stops();
  });

  it("is given up at the run's stop, which says and tells nothing of it", async () => {
    const busy = await busyEndpoint();
    const run = await starts(new JoiningHost());
    run.host.joins(1, busy);
    run.host.joins(2, busy);
    await run.host.hears(1, Connecting);
    await run.host.hears(2, Connecting);
    await sleep(100);
    const asked = performance.now();
    await run.stops();
    expect(performance.now() - asked).toBeLessThan(stillMilliseconds);
    expect(run.host.told).toHaveLength(2);
    expect(run.says("could not connect")).toBe(false);
  });

  it("is given up before the connections of the run's exports are ended", async () => {
    const asked: string[] = [];
    opensTheRunsWireAs((opened) => {
      const { stopConnecting, end } = opened;
      return Object.assign(opened, { stopConnecting: () => (asked.push("stopConnecting"), stopConnecting()), end: (connection: number) => (asked.push("end"), end(connection)) });
    });
    const at = endpoint();
    const host = new JoiningHost();
    host.exports.push({ capabilities: [relay], endpoint: at, secret: new Uint8Array(Buffer.from(secretText)) });
    const run = await starts(host);
    await connectsTo(at);
    host.joins(1, await busyEndpoint());
    await host.hears(1, Connecting);
    await sleep(quietMilliseconds);
    await run.stops();
    expect(asked).toEqual(["stopConnecting", "end"]);
  });

  it("for an import of the plan is given up at the run's stop as well", async () => {
    const host = new JoiningHost();
    host.imports.push({ endpoint: await busyEndpoint(), secret: new Uint8Array(32).fill(7) });
    const stop = new AbortController();
    const starting = starts(host, { signal: stop.signal });
    await within("start", () => host.calls.includes("start"));
    await sleep(100);
    const asked = performance.now();
    stop.abort();
    const run = await starting;
    await run.ends();
    expect(performance.now() - asked).toBeLessThan(stillMilliseconds);
    expect(run.says("could not connect")).toBe(false);
  });

  it("and answers once the run stopped has its connection ended with the run", async () => {
    const from = new Exporter("alpha");
    const held = gate();
    holdsEachConnect(() => held.passed);
    const run = await starts(new JoiningHost());
    run.host.joins(1, from.endpoint);
    await run.host.hears(1, Connecting);
    await sleep(quietMilliseconds);
    const stopped = run.stops();
    await sleep(quietMilliseconds);
    expect(run.host.calls.at(-1)).not.toBe("stop");
    held.opens();
    await stopped;
    expect(run.host.told).toHaveLength(1);
  });
});

describe("what a plan names and the program cannot use", () => {
  it("is logged in the plan's order, whichever connect answers first", async () => {
    let connects = 0;
    opensTheRunsWireAs((opened) => {
      const connect = opened.connect;
      return Object.assign(opened, {
        connect: (...given: Parameters<WireAddon["connect"]>) => {
          const at = connects++;
          return at === 2 ? undefined : connect(...given)?.then((answer) => sleep(100 * (4 - at)).then(() => answer));
        },
      });
    });
    const host = new JoiningHost();
    const endpoints = [endpoint(), endpoint(), endpoint(), endpoint()];
    [endpoints[0], undefined, ...endpoints.slice(1)].forEach((at) => host.imports.push({ ...(at === undefined ? {} : { endpoint: at }), secret: new Uint8Array(32).fill(7) }));
    const run = await starts(host);
    const said = run.entries.filter((entry) => entry.message.includes("could not connect"));
    expect(said.map((entry) => /The import from (.*?) could not connect/.exec(entry.message)?.[1])).toEqual([endpoints[0], "(no endpoint)", ...endpoints.slice(1)]);
    expect(said.map((entry) => entry.level)).toEqual(Array(5).fill("error"));
    expect(said[3]!.message).toContain("no memory or no thread");
    expect(connects).toBe(4);
    expect(host.imports.every(({ secret }) => secret!.every((byte) => byte === 0))).toBe(true);
    await run.stops();
  });

  it("is logged behind an import that connected", async () => {
    const from = new Exporter("alpha");
    const nowhere = endpoint();
    const host = new JoiningHost();
    [from.endpoint, nowhere].forEach((at) => host.imports.push({ endpoint: at, secret: new Uint8Array(Buffer.from(secretText)) }));
    const run = await starts(host);
    await within("the failure's line", () => run.says(`The import from ${nowhere} could not connect`));
    await run.stops();
  });

  it("is logged behind an import given up at the stop", async () => {
    const nowhere = endpoint();
    const host = new JoiningHost();
    [await busyEndpoint(), nowhere].forEach((at) => host.imports.push({ endpoint: at, secret: new Uint8Array(32).fill(7) }));
    const stop = new AbortController();
    const starting = starts(host, { signal: stop.signal });
    await sleep(quietMilliseconds);
    stop.abort();
    const run = await starting;
    await run.ends();
    expect(run.entries.filter((entry) => entry.message.includes("could not connect")).map((entry) => entry.message)).toEqual([expect.stringContaining(nowhere)]);
  });

  it("leaves no secret of an export behind, whether that listens or could not", async () => {
    const at = endpoint();
    const host = new JoiningHost();
    const secrets = [7, 8].map((byte) => new Uint8Array(32).fill(byte));
    secrets.forEach((secret) => host.exports.push({ capabilities: [relay], endpoint: at, secret }));
    const run = await starts(host);
    expect(run.entries.filter((entry) => entry.message.includes("could not listen"))).toHaveLength(1);
    expect(secrets.every((secret) => secret.every((byte) => byte === 0))).toBe(true);
    await run.stops();
  });

  it("leaves no secret behind when the run ends before it reached them", async () => {
    declared.declaration = "library-that-is-missing.json";
    const host = new JoiningHost();
    const secrets = [7, 8].map((byte) => new Uint8Array(32).fill(byte));
    host.exports.push({ capabilities: [relay], endpoint: endpoint(), secret: secrets[0]! });
    host.imports.push({ endpoint: endpoint(), secret: secrets[1]! });
    const run = await starts(host);
    await run.ends();
    expect(run.says("The run ends: carrying out the plan failed")).toBe(true);
    expect(secrets.map((secret) => secret.every((byte) => byte === 0))).toEqual([true, true]);
  });

  it("is an export without an endpoint, whose secret is wiped all the same", async () => {
    const host = new JoiningHost();
    const secret = new Uint8Array(32).fill(7);
    host.exports.push({ capabilities: [relay], secret });
    const run = await starts(host);
    expect(run.says("The export at (no endpoint) could not be registered")).toBe(true);
    expect(secret.every((byte) => byte === 0)).toBe(true);
    await run.stops();
  });
});

describe("a join the program cannot or may not take", () => {
  it("is left alone when a stop came during the tick that answered it", async () => {
    const stop = new AbortController();
    const host = new JoiningHost();
    host.asJoinsAreAnswered = () => stop.abort();
    const secret = host.joins(1, endpoint())!;
    const run = await starts(host, { signal: stop.signal });
    await run.ends();
    expect(host.told).toHaveLength(0);
    expect(host.ticks).toBe(1);
    expect(secret.every((byte) => byte === 0)).toBe(true);
  });

  it("is told as not opened without a thread, and the next one is taken", async () => {
    refusesThreads(1);
    const host = new JoiningHost();
    host.joins(1, endpoint());
    const run = await starts(host);
    expect(await host.hears(1, NotOpened)).toMatchObject({ why: JoinWhy.NoResources, was_listed: 0, detail: expect.stringMatching(/./) });
    expect(host.told).toHaveLength(1);
    host.joins(2, endpoint());
    await host.hears(2, Ended);
    expect(host.told).toHaveLength(3);
    await run.stops();
  });

  it("is told as not opened when the wire cannot be made, which the log says", async () => {
    opensTheRunsWireAs(() => {
      throw new Error("the invented wire is broken");
    });
    const run = await starts(new JoiningHost());
    run.host.joins(1, endpoint());
    expect((await run.host.hears(1, NotOpened)).detail).toContain("the invented wire is broken");
    expect(run.says("the invented wire is broken")).toBe(true);
    await run.stops();
  });

  it.each([
    ["an id of 0", (host: JoiningHost) => [host.joins(1, "somewhere"), host.joins(0, "somewhere")], "the join 0, which is no id"],
    ["an id given twice", (host: JoiningHost) => [host.joins(1, "somewhere"), host.joins(1n, "somewhere-else")], "the join 1, whose id is taken"],
    ["no endpoint", (host: JoiningHost) => [host.joins(1, undefined)], "the join 1 without an endpoint"],
    ["no secret", (host: JoiningHost) => [host.joins(1, "somewhere", null)], "the join 1 without a secret of a length the wire takes"],
    ["a secret of 31 bytes", (host: JoiningHost) => [host.joins(1, "somewhere", "s".repeat(31))], "the join 1 without a secret of a length the wire takes"],
    ["a secret of 257 bytes", (host: JoiningHost) => [host.joins(1, "somewhere", "s".repeat(257))], "the join 1 without a secret of a length the wire takes"],
    ["no `joined` to tell", (host: JoiningHost) => ((host.servesJoined = false), [host.joins(1, "somewhere")]), "joins, but the provider has no `joined` to be told of them"],
  ])("ends the run for %s, none of the answer connected", async (_, queues, said) => {
    const host = new JoiningHost();
    const secrets = queues(host);
    const run = await starts(host);
    await run.ends();
    expect(run.says(`tick answered ${said}`)).toBe(true);
    expect(host.told).toHaveLength(0);
    expect(host.ticks).toBe(1);
    expect(run.says("could not connect")).toBe(false);
    expect(secrets.every((secret) => secret === undefined || secret.every((byte) => byte === 0))).toBe(true);
  });

  it("ends the run for the id of a join that has not ended", async () => {
    const from = new Exporter("alpha");
    const run = await starts(new JoiningHost());
    run.host.joins(1, from.endpoint);
    await run.host.hears(1, Listed);
    run.host.joins(1, from.endpoint);
    await run.ends();
    expect(run.says("tick answered the join 1, whose id is taken")).toBe(true);
  });

  it("is taken with a secret of the longest length", async () => {
    const run = await starts(new JoiningHost());
    run.host.joins(1, endpoint(), "s".repeat(256));
    expect((await run.host.hears(1, Ended)).why).toBe(JoinWhy.NoEndpoint);
    await run.stops();
  });

  it.each([Connecting, Ended])("ends the run when the provider refuses the state %i", async (state) => {
    const host = new JoiningHost();
    host.refusesAt = state;
    host.joins(1, endpoint());
    const run = await starts(host);
    await run.ends();
    expect(host.told).toHaveLength(state === Connecting ? 1 : 2);
    expect(run.says("The run ends: joined answered refused: the test's provider will not run on")).toBe(true);
  });
});

describe("what the engine says before a connect answered", () => {
  it("is kept: a list, and an end", async () => {
    const from = new Exporter("alpha");
    holdsEachConnect(() => sleep(quietMilliseconds));
    const run = await starts(new JoiningHost());
    run.host.joins(1, from.endpoint);
    expect((await run.host.hears(1, Listed)).capabilities).toEqual([relay]);
    run.host.joins(2, from.endpoint, anotherSecret);
    expect((await run.host.hears(2, Ended)).why).toBe(JoinWhy.NotTrusted);
    await greets("alpha");
    await run.stops();
  });

  it("reaches its own join among several", async () => {
    const from = new Exporter("alpha");
    holdsEachConnect(() => sleep(quietMilliseconds));
    const host = new JoiningHost();
    host.joins(1, from.endpoint, anotherSecret);
    host.joins(2, endpoint());
    host.joins(3, from.endpoint);
    host.joins(4, from.endpoint, anotherSecret);
    const run = await starts(host);
    expect((await host.hears(1, Ended)).why).toBe(JoinWhy.NotTrusted);
    expect((await host.hears(2, Ended)).why).toBe(JoinWhy.NoEndpoint);
    expect((await host.hears(3, Listed)).capabilities).toEqual([relay]);
    expect((await host.hears(4, Ended)).why).toBe(JoinWhy.NotTrusted);
    expect(host.was(3, Ended)).toBeUndefined();
    await run.stops();
  });
});

describe("what goes on beside a join", () => {
  it("holds up no state of it, though events never pause", async () => {
    const from = new Exporter("alpha");
    watching.publishesWithoutEnd = true;
    const host = new JoiningHost();
    host.tickEvery = 0;
    host.joins(1, from.endpoint);
    const run = await starts(host);
    await host.hears(1, Listed);
    from.stops();
    await host.hears(1, Ended);
    expect(host.ticks).toBeLessThanOrEqual(4);
    await run.stops();
  });

  it("is waited for once when it woke the run, which is idle again after", async () => {
    const from = new Exporter("alpha");
    const host = new JoiningHost();
    host.tickEvery = 0;
    host.joins(1, from.endpoint);
    const run = await starts(host);
    await host.hears(1, Listed);
    await sleep(quietMilliseconds);
    const turns = vi.spyOn(globalThis, "setImmediate");
    await sleep(quietMilliseconds);
    expect(turns.mock.calls.length).toBeLessThanOrEqual(5);
    turns.mockRestore();
    await run.stops();
  });

  it("is a stop its own log line asks for, after which nothing is told", async () => {
    const stop = new AbortController();
    const run = await starts(new JoiningHost(), { signal: stop.signal, asALineIsLogged: (message) => message.includes("could not connect") && stop.abort() });
    run.host.joins(1, endpoint());
    await run.ends();
    expect(run.host.told).toHaveLength(1);
  });
});

/** Has the engine answer a contract as `answers` says, or as it would where that says nothing. */
function losesContracts(answers: (capability: string) => number | undefined): string[] {
  const handedIn: string[] = [];
  opensTheRunsWireAs((opened) => {
    const contract = opened.contract;
    return Object.assign(opened, {
      contract: (capability: string, description: bigint) => {
        handedIn.push(capability);
        return answers(capability) ?? contract(capability, description);
      },
    });
  });
  return handedIn;
}

describe("a log that throws, which is the caller's own", () => {
  it("loses no end of a join", async () => {
    const from = new Exporter("alpha");
    const heard = await uncaughtDuring(async () => {
      const run = await starts(new JoiningHost(), { asALineIsLogged: isFullAt("The import from") });
      run.host.joins(1, endpoint());
      expect((await run.host.hears(1, Ended)).why).toBe(JoinWhy.NoEndpoint);
      run.host.joins(2, from.endpoint, anotherSecret);
      expect((await run.host.hears(2, Ended)).why).toBe(JoinWhy.NotTrusted);
      await run.stops();
    });
    expect(heard).toEqual([expect.stringMatching(/^uncaughtException: .*could not connect/), expect.stringMatching(/^uncaughtException: .*was refused/)]);
  });

  it("at a contract the engine did not take leaves the join told and the run serving", async () => {
    const from = new Exporter("alpha");
    let lost = 1;
    losesContracts(() => (lost-- > 0 ? EngineOutcome.OutOfMemory : undefined));
    const heard = await uncaughtDuring(async () => {
      const run = await starts(new JoiningHost(), { asALineIsLogged: isFullAt("cannot cross") });
      run.host.joins(1, from.endpoint);
      expect((await run.host.hears(1, NotOpened)).why).toBe(JoinWhy.NoResources);
      run.host.joins(2, from.endpoint);
      await run.host.hears(2, Listed);
      await run.stops();
    });
    expect(heard).toEqual([expect.stringMatching(/^uncaughtException: .*cannot cross/)]);
  });

  it("at a wire that cannot be opened leaves the join told and the run serving", async () => {
    opensTheRunsWireAs(() => {
      throw new Error("the invented wire is broken");
    });
    const heard = await uncaughtDuring(async () => {
      const run = await starts(new JoiningHost(), { asALineIsLogged: isFullAt("could not be opened") });
      run.host.joins(1, endpoint());
      expect((await run.host.hears(1, NotOpened)).detail).toContain("the invented wire is broken");
      const { ticks } = run.host;
      await within("another tick", () => run.host.ticks > ticks);
      await run.stops();
    });
    expect(heard).toEqual([expect.stringMatching(/^uncaughtException: .*could not be opened/)]);
  });

  it("at the failed release of a refused mirror is no unhandled rejection", async () => {
    const from = new Exporter("alpha");
    failsTheActivation("alpha");
    failsTheRelease("alpha");
    const heard = await uncaughtDuring(async () => {
      const run = await starts(new JoiningHost(), { asALineIsLogged: isFullAt("Releasing the mirror") });
      run.host.joins(1, from.endpoint);
      expect((await run.host.hears(1, Listed)).capabilities).toEqual([]);
      from.stops();
      await run.host.hears(1, Ended);
      await run.stops();
    });
    expect(heard).toEqual([expect.stringMatching(/^uncaughtException: .*the invented release failed/)]);
  });

  it("at what ends the run keeps `stop` from nothing, and surfaces only after it", async () => {
    const held = gate();
    holdsTheRelease("beta", held.passed);
    const host = new JoiningHost();
    let calledBefore: string | undefined;
    const heard = await uncaughtDuring(async () => {
      const run = await starts(host, { asALineIsLogged: isFullAt("The run ends") });
      host.joins(0, endpoint());
      await within("the end of the plan", () => run.says("The run ends"));
      await sleep(50);
      held.opens();
      await run.ends();
    }, () => (calledBefore = host.calls.at(-1)));
    expect(heard).toEqual([expect.stringMatching(/^uncaughtException: .*which is no id/)]);
    expect(calledBefore).toBe("stop");
  });

  it("at the failure of `stop` itself surfaces it as well", async () => {
    const host = new JoiningHost();
    host.refusesToStop = true;
    const heard = await uncaughtDuring(async () => {
      const run = await starts(host, { asALineIsLogged: isFullAt("The run ends") });
      expect(await run.running.stop()).toBe(failedRunExit);
    });
    expect(heard).toEqual([expect.stringMatching(/^uncaughtException: .*the test's provider will not stop/)]);
  });

  it("surfaces once `stop` answered, though the host's own end hangs", async () => {
    const held = gate();
    const { destroy } = Host.prototype;
    vi.spyOn(Host.prototype, "destroy").mockImplementation(async function (this: Host) {
      await held.passed;
      return destroy.call(this);
    });
    const host = new JoiningHost();
    host.joins(0, endpoint());
    const heard = await uncaughtDuring(async () => {
      await starts(host, { asALineIsLogged: isFullAt("The run ends") });
      await within("stop", () => host.calls.includes("stop"));
    });
    held.opens();
    expect(heard).toEqual([expect.stringMatching(/^uncaughtException: .*which is no id/)]);
  });
});

describe("a contract the engine did not take", () => {
  it("for want of memory is handed in again at the next join", async () => {
    const from = new Exporter("alpha");
    let lost = 1;
    losesContracts(() => (lost-- > 0 ? EngineOutcome.OutOfMemory : undefined));
    const host = new JoiningHost();
    host.joins(1, from.endpoint);
    const run = await starts(host);
    expect((await host.hears(1, NotOpened)).why).toBe(JoinWhy.NoResources);
    host.joins(2, from.endpoint);
    expect((await host.hears(2, Listed)).capabilities).toEqual([relay]);
    await run.stops();
  });

  it("for good is handed in once and holds up no join", async () => {
    declared.declaration = "library-publishes-two-relays.json";
    const handedIn = losesContracts((capability) => (capability === "stub-host.relay-also" ? EngineOutcome.Malformed : undefined));
    const from = new Exporter("alpha");
    const run = await starts(new JoiningHost());
    run.host.joins(1, endpoint());
    await run.host.hears(1, Ended);
    expect(run.says("stub-host.relay-also cannot cross: the wire refuses its contract")).toBe(true);
    run.host.joins(2, from.endpoint);
    expect((await run.host.hears(2, Listed)).capabilities).toEqual([relay]);
    expect(handedIn.filter((capability) => capability === "stub-host.relay-also")).toHaveLength(1);
    await run.stops();
  });
});

describe("the end of a join", () => {
  it("says that nobody listens, and says it again for another try", async () => {
    const at = endpoint();
    const run = await starts(new JoiningHost());
    run.host.joins(1, at);
    expect(await run.host.hears(1, Ended)).toMatchObject({ why: JoinWhy.NoEndpoint, was_listed: 0, detail: expect.stringMatching(/./) });
    run.host.joins(2, at);
    expect((await run.host.hears(2, Ended)).why).toBe(JoinWhy.NoEndpoint);
    expect(run.host.told).toHaveLength(4);
    expect(run.entries.filter((entry) => entry.message.includes("could not connect")).map((entry) => entry.level)).toEqual(["info", "info"]);
    await run.stops();
  });

  it.skipIf(process.platform === "win32")("says that others than this user reach the endpoint", async () => {
    const at = reachableEndpoint();
    expect(existsSync(at)).toBe(false);
    const run = await starts(new JoiningHost());
    run.host.joins(1, at);
    expect(await run.host.hears(1, Ended)).toMatchObject({ why: JoinWhy.OtherUser, was_listed: 0 });
    await run.stops();
  });

  it("says that the other program has another secret", async () => {
    const from = new Exporter("alpha");
    const run = await starts(new JoiningHost());
    run.host.joins(1, from.endpoint, anotherSecret);
    expect(await run.host.hears(1, Ended)).toMatchObject({ why: JoinWhy.NotTrusted, was_listed: 0 });
    expect(run.entries.find((entry) => entry.message.includes("was refused"))?.level).toBe("info");
    await run.stops();
  });

  it("says that the other program speaks another version of the wire", async () => {
    const at = await endpointOfAnotherVersion();
    const run = await starts(new JoiningHost());
    run.host.joins(1, at);
    expect(await run.host.hears(1, Ended)).toMatchObject({ why: JoinWhy.OtherVersion, was_listed: 0, detail: expect.stringContaining("wire version") });
    expect(run.says("was refused: the listener speaks wire version")).toBe(true);
    await run.stops();
  });

  it("is told only once its mirrors' names are free, so the next join gets them", async () => {
    const first = new Exporter("alpha");
    const second = new Exporter("alpha");
    const held = gate();
    holdsTheRelease("alpha", held.passed);
    const host = new JoiningHost();
    host.tickEvery = 0;
    host.joins(1, first.endpoint);
    host.asAStateIsTold = (told) => void (told.id === 1 && told.state === Ended && host.joins(2, second.endpoint));
    const run = await starts(host);
    await host.hears(1, Listed);
    first.stops();
    await sleep(quietMilliseconds);
    expect(host.was(1, Ended)).toBeUndefined();
    held.opens();
    await host.hears(1, Ended);
    expect((await host.hears(2, Listed)).capabilities).toEqual([relay]);
    await watches("+-+");
    await greets("alpha");
    await run.stops();
  });

  it("waits for a refused mirror's release, which wakes the run by itself", async () => {
    const from = new Exporter("alpha");
    const held = gate();
    failsTheActivation("alpha");
    holdsTheRelease("alpha", held.passed);
    const host = new JoiningHost();
    host.tickEvery = 0;
    host.joins(1, from.endpoint);
    const run = await starts(host);
    expect((await host.hears(1, Listed)).capabilities).toEqual([]);
    from.stops();
    await sleep(quietMilliseconds);
    expect(host.was(1, Ended)).toBeUndefined();
    held.opens();
    await host.hears(1, Ended);
    await run.stops();
  });

  it("says that it had been listed, though it was over before that could be told", async () => {
    const from = new Exporter("alpha");
    const held = gate();
    const host = new JoiningHost();
    host.asAStateIsTold = (told) => (told.state === Connecting ? held.passed : undefined);
    const run = await starts(host);
    host.joins(1, from.endpoint);
    await watches("+");
    await sleep(quietMilliseconds);
    from.stops();
    await watches("+-");
    held.opens();
    expect(await host.hears(1, Ended)).toMatchObject({ why: JoinWhy.Closed, was_listed: 1 });
    expect(host.was(1, Listed)).toBeUndefined();
    await run.stops();
  });

  it("was not listed when its mirrors had not settled", async () => {
    const from = new Exporter("alpha");
    const held = gate();
    holdsTheActivation("alpha", held.passed);
    const run = await starts(new JoiningHost());
    run.host.joins(1, from.endpoint);
    await watches("+");
    from.stops();
    await sleep(quietMilliseconds);
    expect(run.host.told).toHaveLength(1);
    held.opens();
    expect(await run.host.hears(1, Ended)).toMatchObject({ why: JoinWhy.Closed, was_listed: 0 });
    expect(run.host.was(1, Listed)).toBeUndefined();
    await run.stops();
  });
});

describe("the list of a join", () => {
  it("is told only once its mirrors settled", async () => {
    const from = new Exporter("alpha");
    const held = gate();
    holdsTheActivation("alpha", held.passed);
    const run = await starts(new JoiningHost());
    run.host.joins(1, from.endpoint);
    await watches("+");
    await sleep(quietMilliseconds);
    expect(run.host.was(1, Listed)).toBeUndefined();
    held.opens();
    expect((await run.host.hears(1, Listed)).capabilities).toEqual([relay]);
    await run.stops();
  });

  it("names nothing of a plugin whose name stands already", async () => {
    const first = new Exporter("alpha");
    const second = new Exporter("alpha");
    const run = await starts(new JoiningHost());
    run.host.joins(1, first.endpoint);
    await run.host.hears(1, Listed);
    run.host.joins(2, second.endpoint);
    expect((await run.host.hears(2, Listed)).capabilities).toEqual([]);
    expect(watching.watched).toBe("+");
    await run.stops();
  });

  it("is told once, and a change after it is watched", async () => {
    const from = new Exporter("alpha");
    const run = await starts(new JoiningHost());
    run.host.joins(1, from.endpoint);
    await run.host.hears(1, Listed);
    await watches("+");
    from.withdraws("alpha");
    await watches("+-");
    from.provides("gamma");
    await watches("+-+");
    await sleep(100);
    expect(run.host.told).toHaveLength(2);
    from.stops();
    expect((await run.host.hears(1, Ended)).was_listed).toBe(1);
    await run.stops();
  });

  it("does not name a provider withdrawn before it was told", async () => {
    const from = new Exporter("alpha");
    const held = gate();
    const host = new JoiningHost();
    host.asAStateIsTold = (told) => (told.state === Connecting ? held.passed : undefined);
    const run = await starts(host);
    host.joins(1, from.endpoint);
    await watches("+");
    from.withdraws("alpha");
    await watches("+-");
    held.opens();
    expect((await host.hears(1, Listed)).capabilities).toEqual([]);
    await run.stops();
  });

  it("names a capability of two mirrors once", async () => {
    const from = new Exporter("alpha", "gamma");
    const run = await starts(new JoiningHost());
    run.host.joins(1, from.endpoint);
    expect((await run.host.hears(1, Listed)).capabilities).toEqual([relay]);
    await watches("++");
    from.stops();
    await run.host.hears(1, Ended);
    expect(watching.watched).toBe("++--");
    await run.stops();
  });
});

describe("a stop between what is told", () => {
  it("leaves the joins of an answer after the first untaken", async () => {
    const stop = new AbortController();
    const connects: string[] = [];
    opensTheRunsWireAs((opened) => {
      const connect = opened.connect;
      return Object.assign(opened, { connect: (...given: Parameters<WireAddon["connect"]>): Promise<ConnectAnswer> | undefined => (connects.push(given[0]), connect(...given)) });
    });
    const host = new JoiningHost();
    host.asAStateIsTold = (told) => void (told.id === 1 && told.state === Connecting && stop.abort());
    const first = endpoint();
    host.joins(1, first);
    const untaken = host.joins(2, endpoint())!;
    const run = await starts(host, { signal: stop.signal });
    await run.ends();
    expect(host.told).toHaveLength(1);
    expect(connects).toEqual([first]);
    expect(untaken.every((byte) => byte === 0)).toBe(true);
  });

  it("leaves the states after the first untold", async () => {
    const stop = new AbortController();
    const host = new JoiningHost();
    host.asAStateIsTold = async (told) => {
      if (told.id === 2 && told.state === Connecting) {
        await sleep(quietMilliseconds);
      }
      if (told.state === Ended) {
        stop.abort();
      }
    };
    host.joins(1, endpoint());
    host.joins(2, endpoint());
    const run = await starts(host, { signal: stop.signal });
    await run.ends();
    expect(host.told.map(({ id, state }) => [id, state])).toEqual([[1, Connecting], [2, Connecting], [1, Ended]]);
  });
});

describe("a stop while a state is told", () => {
  it.each([Listed, Ended])("is followed by no tick, the state being %i", async (state) => {
    const from = new Exporter("alpha");
    const stop = new AbortController();
    const host = new JoiningHost();
    host.tickEvery = 0;
    host.asAStateIsTold = (told) => void (told.state === state && stop.abort());
    host.joins(1, state === Listed ? from.endpoint : endpoint());
    const run = await starts(host, { signal: stop.signal });
    await run.ends();
    expect(host.calls.slice(-2)).toEqual(["joined", "stop"]);
  });
});

describe("many joins", () => {
  it("come while others end, each taken once and ended once", async () => {
    const from = [new Exporter("alpha"), new Exporter("gamma"), new Exporter("delta")];
    const nowhere = endpoint();
    const run = await starts(new JoiningHost());
    const ids = Array.from({ length: 50 }, (_, at) => at + 1);
    for (const id of ids) {
      run.host.joins(id, from[id % 4]?.endpoint ?? nowhere);
      if (id === 25) {
        await run.host.hears(4, Listed);
        from[0]!.stops();
      }
      await sleep(2);
    }
    for (const id of ids) {
      await run.host.hears(id, Connecting);
      if (id % 4 === 0 || id % 4 === 3) {
        await run.host.hears(id, Ended);
      }
    }
    from[1]!.stops();
    from[2]!.stops();
    for (const id of ids) {
      await run.host.hears(id, Ended);
      const states = run.host.told.filter((told) => told.id === id).map((told) => told.state);
      expect([[Connecting, Ended], [Connecting, Listed, Ended]]).toContainEqual(states);
    }
    expect(watching.relays).toEqual([]);
    await run.stops();
  });
});

describe("the secret of a join", () => {
  it("is wiped once the connect has it, whether that connects, fails or finds no thread", async () => {
    const from = new Exporter("alpha");
    refusesThreads(1);
    const run = await starts(new JoiningHost());
    const secrets = [run.host.joins(1, from.endpoint)!];
    await run.host.hears(1, NotOpened);
    secrets.push(run.host.joins(2, from.endpoint)!);
    await run.host.hears(2, Listed);
    secrets.push(run.host.joins(3, endpoint())!);
    await run.host.hears(3, Ended);
    expect(secrets.map((secret) => secret.every((byte) => byte === 0))).toEqual([true, true, true]);
    await run.stops();
  });
});
