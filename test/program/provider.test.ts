import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import koffi from "koffi";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoadedLibrary } from "../../src/host/index.ts";
import type { HostJoin } from "../../src/program/model.ts";
import { HostProvider } from "../../src/program/provider.ts";
import { HostJoinState, HostJoinWhy } from "../../src/standard/index.ts";
import { temporaryDirectory } from "./world.ts";
import { freeWrittenHosts, libraryAnswering } from "./written-host.ts";

const hostId = "weivel.host";

/** A host library serving `weivel.host` whose `tick` answers `has_next`. */
function tickingLibrary(hasNext: number, joins?: readonly HostJoin[]): LoadedLibrary {
  const bound = { tick: async () => ({ has_next: hasNext, next: 5, ...(joins === undefined ? {} : { joins }) }) };
  return { declaration: { importName: "ticking" }, described: new Map([[hostId, bound]]) } as unknown as LoadedLibrary;
}

afterEach(() => {
  vi.restoreAllMocks();
  freeWrittenHosts();
});

/** Every copy of native bytes the bindings make from now on that holds one of `secrets`, as a struct's copy does not. */
function copiesMadeOf(secrets: readonly Uint8Array[]): Uint8Array[] {
  const sought = secrets.map((secret) => Buffer.from(secret));
  const copies: Uint8Array[] = [];
  const { decode } = koffi;
  vi.spyOn(koffi, "decode").mockImplementation(((...given: Parameters<typeof decode>) => {
    const decoded: unknown = decode(...given);
    if (decoded instanceof Uint8Array && sought.some((secret) => Buffer.from(decoded).includes(secret))) {
      copies.push(decoded);
    }
    return decoded;
  }) as typeof decode);
  return copies;
}

describe("the host provider's tick", () => {
  it("answers the next time for has_next 1 and none for 0", async () => {
    expect(await HostProvider.of(tickingLibrary(1), hostId).tick(0)).toEqual({ at: 5, joins: [] });
    expect(await HostProvider.of(tickingLibrary(0), hostId).tick(0)).toEqual({ at: undefined, joins: [] });
  });

  it("refuses any other has_next as a malformed answer, which ends the run", async () => {
    await expect(HostProvider.of(tickingLibrary(2), hostId).tick(0)).rejects.toThrow(/has_next 2/);
  });

  it("wipes the secrets of the joins such an answer carries", async () => {
    const secret = new Uint8Array(32).fill(3);
    await expect(HostProvider.of(tickingLibrary(2, [{ id: 1, endpoint: "somewhere", secret }, { id: 2 }]), hostId).tick(0)).rejects.toThrow(/has_next 2/);
    expect(secret.every((byte) => byte === 0)).toBe(true);
  });

  it("answers the joins a C provider wrote, the only copy of each secret in the program's hands", async () => {
    const joins = [
      { id: 1n, endpoint: "first", secret: new Uint8Array(32).fill(3) },
      { id: 2n ** 63n + 1n, endpoint: "second", secret: new Uint8Array(40).fill(4) },
    ];
    const copies = copiesMadeOf(joins.map(({ secret }) => secret));

    const answered = await HostProvider.of(libraryAnswering({ joins }), hostId).tick(0);

    expect(answered.joins.map(({ id, endpoint, secret }) => ({ id: BigInt(id), endpoint, secret: [...secret!] }))).toEqual(joins.map((given) => ({ ...given, secret: [...given.secret] })));
    answered.joins.forEach(({ secret }) => secret!.fill(0));
    expect(copies).toHaveLength(2);
    expect(copies.every((copy) => copy.every((byte) => byte === 0))).toBe(true);
  });

  it("leaves no secret behind of an answer that cannot be read to its end", async () => {
    const secret = new Uint8Array(32).fill(3);
    const copies = copiesMadeOf([secret]);
    const joins = [{ id: 1n, endpoint: "first", secret }, { id: 2n, endpoint: "second", secret: null }];

    await expect(HostProvider.of(libraryAnswering({ joins }), hostId).tick(0)).rejects.toThrow("secret as NULL beside a count of 32");

    expect(copies.map((copy) => [...copy])).toEqual([Array(32).fill(0)]);
  });

  it("refuses joins given as NULL beside a count", async () => {
    await expect(HostProvider.of(libraryAnswering({ count: 1 }), hostId).tick(0)).rejects.toThrow("joins as NULL beside a count of 1");
  });
});

describe("the host provider's joined", () => {
  it("is told each state as the C struct carries it, an empty list as none", async () => {
    const directory = temporaryDirectory();
    writeFileSync(join(directory, "stub-host.json"), JSON.stringify({ mode: "serve", plugins: [], recordsDetails: true }));
    const provider = HostProvider.of(libraryAnswering({}), hostId);
    expect(provider.hearsJoins).toBe(true);
    await provider.start([directory]);

    await provider.joined({ id: 7, state: HostJoinState.Connecting });
    await provider.joined({ id: 2n ** 63n + 1n, state: HostJoinState.Listed, capabilities: ["alpha.relay", "beta.relay"] });
    await provider.joined({ id: 7, state: HostJoinState.Ended, why: HostJoinWhy.Closed, was_listed: 1, detail: "it\u0000left" });
    await provider.stop();

    expect(readFileSync(join(directory, "record.txt"), "utf8").trim().split("\n").slice(1, -1)).toEqual([
      "joined 7 connecting why 0 was-listed 0 no-detail",
      'joined 9223372036854775809 listed why 0 was-listed 0 no-detail "alpha.relay" "beta.relay"',
      'joined 7 ended why 5 was-listed 1 "it\\\\0left"',
    ]);
  });

  it("is not there in a provider compiled before it", () => {
    expect(HostProvider.of(libraryAnswering({ endsBefore: "joined" }), hostId).hearsJoins).toBe(false);
  });
});
