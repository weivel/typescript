import { describe, expect, it } from "vitest";
import type { Host, LoadedLibrary } from "../../src/host/index.ts";
import { PluginScopes, type RefusedScope } from "../../src/program/scopes.ts";
import type { StandardServiceIds } from "../../src/standard/index.ts";
import { recordingLogger } from "../context/world.ts";

const ids: StandardServiceIds = {
  config: "weivel.config",
  secrets: "weivel.secrets",
  paths: "weivel.paths",
  log: "weivel.log",
  scope: "weivel.scope",
  host: "weivel.host",
  events: "weivel.events",
};

interface ScopeWorld {
  readonly events: string[];
  readonly scopes: PluginScopes;
  readonly log: ReturnType<typeof recordingLogger>;
}

interface FurtherServices {
  /** The further services the scope answers, as the bound `open` answers them. */
  readonly services?: readonly object[];
}

/**
 * Scopes over a host that offers each definition until it reaches `refusedId`, which it refuses, and whose
 * withdrawal of `failingWithdrawal` throws; every offer, withdrawal and release is recorded in `events`.
 */
function scopeWorld(refusedId: string, failingWithdrawal?: string, further: FurtherServices = {}): ScopeWorld {
  const events: string[] = [];
  const host = {
    registerPluginService(_plugin: bigint, type: { id: string }) {
      if (type.id === refusedId) {
        throw new Error(`a loaded library declares ${type.id}`);
      }
      events.push(`offer ${type.id}`);
      return () => {
        events.push(`withdraw ${type.id}`);
        if (type.id === failingWithdrawal) {
          throw new Error(`withdrawing ${type.id} failed`);
        }
      };
    },
  } as unknown as Host;
  const answer = { config: {}, secrets: {}, paths: {}, log: {}, services: further.services, release: () => events.push("release scope") };
  const provider = { open: async () => answer };
  const library = { described: new Map([[ids.scope, provider]]) } as unknown as LoadedLibrary;
  const log = recordingLogger();
  const scopes = new PluginScopes(host, ids, log.logger, () => 1);
  scopes.askOf([library]);
  return { events, scopes, log };
}

describe("a plugin's scope that cannot be offered in full", () => {
  it("withdraws every definition offered before the one refused, then releases the scope, and answers why", async () => {
    const world = scopeWorld("weivel.paths");

    const opened = await world.scopes.open(1n, "alpha/manifest.json");

    expect((opened as RefusedScope).refused).toMatch(/could not be offered: a loaded library declares weivel\.paths/);
    expect(world.events).toEqual(["offer weivel.config", "offer weivel.secrets", "withdraw weivel.config", "withdraw weivel.secrets", "release scope"]);
  });

  it("answers the refusal that stopped the offer, not a withdrawal that failed on the way out, which it logs", async () => {
    const world = scopeWorld("weivel.log", "weivel.config");

    const opened = await world.scopes.open(1n, "alpha/manifest.json");

    expect((opened as RefusedScope).refused).toMatch(/a loaded library declares weivel\.log/);
    expect(world.events).toEqual([
      "offer weivel.config",
      "offer weivel.secrets",
      "offer weivel.paths",
      "withdraw weivel.config",
      "withdraw weivel.secrets",
      "withdraw weivel.paths",
      "release scope",
    ]);
    expect(world.log.entries.map((entry) => entry.message)).toEqual([expect.stringMatching(/withdrawing weivel\.config failed/)]);
  });
});

const fourOffered = ["offer weivel.config", "offer weivel.secrets", "offer weivel.paths", "offer weivel.log"];

describe("a plugin's scope answering further services", () => {
  it("offers each under its own id after the four", async () => {
    const world = scopeWorld("", undefined, { services: [{ id: "stub.echo", definition: {} }, { id: "stub.other", definition: {} }] });

    const opened = await world.scopes.open(1n, "alpha/manifest.json");

    expect("refused" in opened).toBe(false);
    expect(world.events).toEqual([...fourOffered, "offer stub.echo", "offer stub.other"]);
  });

  const refusedServices: readonly (readonly [string, object, RegExp])[] = [
    ["a NULL id", { id: null, definition: {} }, /has no id/],
    ["an empty id", { id: "", definition: {} }, /has no id/],
    ...Object.values(ids).map((id) => [`the standard's ${id}`, { id, definition: {} }, /one of the standard's own ids/] as const),
    ["no definition", { id: "stub.echo" }, /has no definition/],
  ];

  it.each(refusedServices)("is refused, offering nothing and releasing the scope, for a service under %s", async (_case, service, detail) => {
    const world = scopeWorld("", undefined, { services: [{ id: "stub.first", definition: {} }, service] });

    const opened = await world.scopes.open(1n, "alpha/manifest.json");

    expect((opened as RefusedScope).refused).toMatch(detail);
    expect(world.events).toEqual(["release scope"]);
  });

  it("is refused, offering nothing, when a service's definition cannot be bound through its description", async () => {
    const service = {
      id: "stub.echo",
      get definition(): never {
        throw new Error("The description carried beside the definition was refused by the check");
      },
    };
    const world = scopeWorld("", undefined, { services: [service] });

    const opened = await world.scopes.open(1n, "alpha/manifest.json");

    expect((opened as RefusedScope).refused).toMatch(/could not be offered: The description carried beside the definition was refused/);
    expect(world.events).toEqual(["release scope"]);
  });

  it("withdraws every offer already made when the host refuses a further service", async () => {
    const world = scopeWorld("stub.second", undefined, { services: [{ id: "stub.first", definition: {} }, { id: "stub.second", definition: {} }] });

    const opened = await world.scopes.open(1n, "alpha/manifest.json");

    expect((opened as RefusedScope).refused).toMatch(/a loaded library declares stub\.second/);
    expect(world.events).toEqual([
      ...fourOffered,
      "offer stub.first",
      "withdraw weivel.config",
      "withdraw weivel.secrets",
      "withdraw weivel.paths",
      "withdraw weivel.log",
      "withdraw stub.first",
      "release scope",
    ]);
  });
});
