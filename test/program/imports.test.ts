import { describe, expect, it } from "vitest";
import { whyOfAConnect, whyOfAnEnd } from "../../src/program/imports.ts";
import { EndedWhy, EngineOutcome } from "../../src/program/wire/records.ts";
import { HostJoinWhy } from "../../src/standard/index.ts";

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
