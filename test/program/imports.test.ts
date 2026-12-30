import { describe, expect, it } from "vitest";
import type { Host } from "../../src/host/index.ts";
import { Imports, whyOfAConnect, whyOfAnEnd } from "../../src/program/imports.ts";
import { Mirrors } from "../../src/program/mirrors.ts";
import type { ConnectAnswer } from "../../src/program/wire/addon.ts";
import { EndedWhy, EngineOutcome } from "../../src/program/wire/records.ts";
import type { Wire } from "../../src/program/wire/wire.ts";
import { HostJoinWhy } from "../../src/standard/index.ts";
import { recordingLogger } from "../context/world.ts";

const at = "somewhere";
const secret = new Uint8Array(32);
const connection = 7;

/** Imports over a wire whose every connect is answered with one connection, and a host taking every mirror. */
function importsOfOneConnection(): { imports: Imports; mirrors: Mirrors } {
  const wire = { connect: async (): Promise<ConnectAnswer> => ({ outcome: EngineOutcome.Done, connection, detail: "" }), mirrored: () => {}, forget: () => {} } as unknown as Wire;
  const host = { register: () => ({ plugin: 1n }), activate: () => ({ plan: { refusals: [] }, outcomes: Promise.resolve([{ state: "active" }]) }), release: async () => {} } as unknown as Host;
  const { logger } = recordingLogger();
  const mirrors = new Mirrors(host, wire, logger, () => {});
  return { mirrors, imports: new Imports(wire, mirrors, logger, () => {}) };
}

describe("an import that is dropped", () => {
  it("takes its mirrors with it", async () => {
    const { imports, mirrors } = importsOfOneConnection();
    imports.connect(at, secret, 1);
    mirrors.stand({ id: 1, connection, importName: "alpha", identity: "alpha", capabilities: [{ capability: "alpha.relay", implementation: {} }] } as unknown as Parameters<Mirrors["stand"]>[0]);
    await expect.poll(() => mirrors.capabilitiesOf(connection)).toEqual(["alpha.relay"]);
    imports.drop(imports.all[0]!);
    expect(mirrors.capabilitiesOf(connection)).toEqual([]);
  });

  it("takes with it what was said of its connection before its connect answered", async () => {
    const { imports } = importsOfOneConnection();
    imports.listed(connection);
    imports.ended(connection, EndedWhy.Closed, "");
    imports.connect(at, secret, 1);
    await expect.poll(() => imports.all[0]).toMatchObject({ listed: true, end: { why: HostJoinWhy.Closed } });
    imports.drop(imports.all[0]!);
    imports.connect(at, secret, 2);
    await expect.poll(() => imports.all[0]?.connection).toBe(connection);
    expect(imports.all[0]).toMatchObject({ id: 2, listed: false, end: undefined });
  });
});

describe("why a join is over", () => {
  it.each([
    [EngineOutcome.NoEndpoint, HostJoinWhy.NoEndpoint],
    [EngineOutcome.Malformed, HostJoinWhy.NoEndpoint],
    [EngineOutcome.NotTrusted, HostJoinWhy.OtherUser],
    [EngineOutcome.Refused, HostJoinWhy.TooLate],
    [EngineOutcome.OutOfMemory, HostJoinWhy.NoResources],
  ])("a connect's outcome %i is told as %i", (outcome, why) => {
    expect(whyOfAConnect(outcome)).toBe(why);
  });

  it.each([
    [EndedWhy.Handshake, HostJoinWhy.NotTrusted],
    [EndedWhy.Version, HostJoinWhy.OtherVersion],
    [EndedWhy.Deadline, HostJoinWhy.TooLate],
    [EndedWhy.Closed, HostJoinWhy.Closed],
    [EndedWhy.Memory, HostJoinWhy.NoResources],
    [EndedWhy.Protocol, HostJoinWhy.Broken],
    [EndedWhy.Bound, HostJoinWhy.Broken],
  ])("a connection's end %i is told as %i", (given, why) => {
    expect(whyOfAnEnd(given)).toBe(why);
  });
});
