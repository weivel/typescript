import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RefusalCode, type Manifest } from "../../src/core/index.ts";
import { ContractMismatchError, type PluginContext } from "../../src/context/index.ts";
import type { LoadedLibrary } from "../../src/host/index.ts";
import type { LibraryDeclaration } from "../../src/standard/index.ts";
import { activated, alive, createHostWorld, type HostWorld } from "../host/world.ts";
import { stubHostDirectory, stubHostLibraryPath } from "../program/world.ts";
import { realStandard } from "../real-standard.ts";

const tally = "stub-host.tally";
const unpublished = "elsewhere.tally";

function contractDeclaration(): LibraryDeclaration {
  const read = realStandard().readLibrary(readFileSync(join(stubHostDirectory, "library-declares-a-contract.json"), "utf8"));
  if (read.value === undefined) {
    throw new Error(`the standard refused the declaration: ${read.refusal?.detail}`);
  }
  return read.value;
}

function checkingWorld(): HostWorld {
  const standard = realStandard();
  return createHostWorld({}, { descriptionCheck: (description, definition) => standard.checkDescription(description, definition) });
}

function loadContract(world: HostWorld): LoadedLibrary {
  return alive(world.host.loadLibrary(contractDeclaration(), stubHostLibraryPath));
}

function providerContext(world: HostWorld): PluginContext {
  const manifest = { importName: "provider", capabilities: { provides: [tally, unpublished] } } as Manifest;
  const plugin = alive(world.host.register(manifest, { activate() {} })).plugin!;
  return alive(world.host.open(plugin));
}

function implementation(...operations: string[]): Record<string, () => void> {
  return Object.fromEntries(operations.map((operation) => [operation, () => {}]));
}

function mismatchOf(provide: () => void): ContractMismatchError {
  try {
    provide();
  } catch (error) {
    if (error instanceof ContractMismatchError) {
      return error;
    }
    throw error;
  }
  throw new Error("the provide was not refused");
}

describe("a provide of a capability a loaded library publishes a contract for", () => {
  it("is refused as contract-mismatch, naming the operation the implementation lacks", () => {
    const world = checkingWorld();
    loadContract(world);
    const context = providerContext(world);

    const mismatch = mismatchOf(() => context.provide(context.capability(tally), implementation("run", "next")));

    expect({ code: mismatch.code, capability: mismatch.capability, subject: mismatch.subject }).toEqual({
      code: "contract-mismatch",
      capability: tally,
      subject: "count",
    });
  });

  it("names the first missing operation in the description's order", () => {
    const world = checkingWorld();
    loadContract(world);
    const context = providerContext(world);

    expect(mismatchOf(() => context.provide(context.capability(tally), implementation("run"))).subject).toBe("count");
    expect(mismatchOf(() => context.provide(context.capability(tally), implementation("count", "run"))).subject).toBe("next");
  });

  it("counts only a function as an offered operation, and refuses what is not an object", () => {
    const world = checkingWorld();
    loadContract(world);
    const context = providerContext(world);

    const notCallable = { ...implementation("run", "next"), count: 1 };
    expect(mismatchOf(() => context.provide(context.capability(tally), notCallable)).subject).toBe("count");
    expect(mismatchOf(() => context.provide(context.capability(tally), null)).subject).toBe("count");
  });

  it("accepts every operation answering a status, with no release required and anything more allowed", () => {
    const world = checkingWorld();
    loadContract(world);
    const context = providerContext(world);

    expect(() => context.provide(context.capability(tally), implementation("count", "run", "next", "release_run", "reset"))).not.toThrow();
  });

  it("provides nothing once refused, so an activation that declared the capability is quarantined for not providing it", async () => {
    const world = checkingWorld();
    loadContract(world);
    const manifest = { importName: "partial", capabilities: { provides: [tally] } } as Manifest;
    const entry = {
      activate(context: PluginContext) {
        mismatchOf(() => context.provide(context.capability(tally), implementation("count")));
      },
    };
    const plugin = alive(world.host.register(manifest, entry)).plugin!;

    const { outcomes } = await activated(world.host, [plugin]);

    expect(outcomes[0]).toMatchObject({ state: "quarantined", refusal: { code: RefusalCode.ActivationMismatch } });
  });

  it("is no longer checked once the library publishing the contract is unloaded", () => {
    const world = checkingWorld();
    loadContract(world).unload();
    const context = providerContext(world);

    expect(() => context.provide(context.capability(tally), {})).not.toThrow();
  });
});

describe("a provide of a capability no loaded library publishes a contract for", () => {
  it("is provided unchecked", () => {
    const world = checkingWorld();
    loadContract(world);
    const context = providerContext(world);

    expect(() => context.provide(context.capability(unpublished), {})).not.toThrow();
  });
});

describe("a library publishing a contract", () => {
  it("publishes it with no service, read by the standard, registering nothing", () => {
    const world = checkingWorld();
    const contractsAlone = JSON.parse(readFileSync(join(stubHostDirectory, "library-declares-a-contract.json"), "utf8"));
    delete contractsAlone.services;
    const read = realStandard().readLibrary(JSON.stringify(contractsAlone));

    const library = alive(world.host.loadLibrary(read.value!, stubHostLibraryPath));
    const context = providerContext(world);

    expect(read.value?.services).toEqual([]);
    expect([library.services.size, library.definitions.size, library.described.size]).toEqual([0, 0, 0]);
    expect(mismatchOf(() => context.provide(context.capability(tally), implementation("run"))).subject).toBe("count");
  });

  it("is refused by the standard's read and by the host when it declares neither a service nor a contract", () => {
    const world = checkingWorld();
    const neither: LibraryDeclaration = { ...contractDeclaration(), services: [], contracts: [] };

    expect(realStandard().readLibrary(JSON.stringify({ importName: "neither", version: "1.0.0" })).value).toBeUndefined();
    expect(() => world.host.loadLibrary(neither, stubHostLibraryPath)).toThrow("declares neither a service nor a contract");
  });

  it("is refused at the load when a service or a contract is declared at no revision", () => {
    const world = checkingWorld();
    const declared = contractDeclaration();
    const services = declared.services.map((service) => ({ ...service, revision: 0 }));
    const contracts = declared.contracts!.map((contract) => ({ ...contract, revision: 0 }));

    expect(() => world.host.loadLibrary({ ...declared, services }, stubHostLibraryPath)).toThrow("at no revision");
    expect(() => world.host.loadLibrary({ ...declared, contracts }, stubHostLibraryPath)).toThrow(`declares ${tally} at no revision`);
  });

  it("is refused at the load while another live library publishes one for the same capability", () => {
    const world = checkingWorld();
    loadContract(world);
    const second: LibraryDeclaration = { ...contractDeclaration(), importName: "second-tally", services: [] };

    expect(() => world.host.loadLibrary(second, stubHostLibraryPath)).toThrow(`A contract for ${tally} is already published`);
  });

  it("is refused at the load when its contract's description is declared to a host given no description check", () => {
    const world = createHostWorld();

    expect(() => world.host.loadLibrary(contractDeclaration(), stubHostLibraryPath)).toThrow("given no descriptionCheck");
  });
});
