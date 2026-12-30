import koffi from "koffi";
import { copyBytesAt } from "../../src/core/memory.ts";
import { bindDefinitionSynchronously, type BoundDefinition, type LoadedLibrary } from "../../src/host/index.ts";
import { readDescription, type Description } from "../../src/host/description/reader.ts";
import { realStandard } from "../real-standard.ts";
import { stubHostLibraryPath } from "./world.ts";

const tickPrototype = koffi.proto("int", ["void *", "int64_t", "void *", "void *"]);
const releasePrototype = koffi.proto("void", ["void *", "void *"]);
const letGo: (() => void)[] = [];

/** Frees every host a test wrote. */
export function freeWrittenHosts(): void {
  letGo.splice(0).forEach((free) => free());
}

export interface WrittenJoin {
  readonly id: bigint;
  readonly endpoint: string;
  /** Null for a NULL secret beside a length, which no reader takes. */
  readonly secret: Uint8Array | null;
}

function blockOf(byteSize: number): object {
  const block = koffi.alloc("uint8_t", byteSize) as object;
  letGo.push(() => koffi.free(block));
  koffi.encode(block, 0, "uint8_t", new Uint8Array(byteSize), byteSize);
  return block;
}

/** Each member's offset in the struct `type` as the contract describes it, and the struct's size. */
function layoutOf(description: Description, type: string): { size: number; at: (member: string) => number } {
  const described = description.types.find(({ name }) => name === type)!;
  return { size: described.size, at: (member) => described.members.find(({ name }) => name === member)!.offset };
}

function writtenJoins(description: Description, joins: readonly WrittenJoin[]): object {
  const { size, at } = layoutOf(description, "weivel_standard_host_join");
  const block = blockOf(size * joins.length);
  joins.forEach(({ id, endpoint, secret }, index) => {
    const start = size * index;
    const endpointBlock = blockOf(endpoint.length + 1);
    koffi.encode(endpointBlock, 0, "uint8_t", Buffer.from(endpoint), endpoint.length);
    const { length } = secret ?? { length: 32 };
    const secretBlock = secret === null ? null : blockOf(length);
    if (secret !== null) {
      koffi.encode(secretBlock!, 0, "uint8_t", secret, length);
    }
    koffi.encode(block, start + at("id"), "uint64_t", id);
    koffi.encode(block, start + at("endpoint"), "void *", endpointBlock);
    koffi.encode(block, start + at("secret"), "void *", secretBlock);
    koffi.encode(block, start + at("secret_length"), "size_t", length);
  });
  return block;
}

/**
 * A library whose `weivel.host` is a C struct written here, bound as a library's own is: its `tick` answers `joins`, or
 * NULL beside a count of `count`, and with `endsBefore` its struct ends before that operation, as a provider compiled
 * before it has it.
 */
export function libraryAnswering({ joins = [], count = joins.length, endsBefore }: { joins?: readonly WrittenJoin[]; count?: number; endsBefore?: string }): LoadedLibrary {
  const library = koffi.load(stubHostLibraryPath);
  letGo.push(() => library.unload());
  const text = (library.func("stub_host_contracts", "const char *", []) as () => string)();
  const contract = realStandard().readContracts(new TextEncoder().encode(text)).value!.named("weivel.host")!;
  const description = readDescription(contract.description);
  const next = layoutOf(description, "weivel_standard_host_next");
  const host = layoutOf(description, description.definition);
  const offsetOf = (operation: string): number => description.operations.find(({ name }) => name === operation)!.offset;

  const tick = koffi.register((_context: unknown, _now: unknown, answered: object) => {
    koffi.encode(answered, next.at("has_next"), "uint32_t", 0);
    koffi.encode(answered, next.at("joins"), "void *", joins.length === 0 ? null : writtenJoins(description, joins));
    koffi.encode(answered, next.at("join_count"), "size_t", count);
    return 0;
  }, koffi.pointer(tickPrototype));
  const release = koffi.register(() => {}, koffi.pointer(releasePrototype));
  letGo.unshift(() => [tick, release].forEach((callback) => koffi.unregister(callback)));

  const served = (library.func(contract.answeredBy!, "void *", []) as () => object)();
  const struct = blockOf(host.size);
  koffi.encode(struct, 0, "uint8_t", copyBytesAt(served, host.size), host.size);
  koffi.encode(struct, 0, "uint32_t", endsBefore === undefined ? host.size : offsetOf(endsBefore));
  koffi.encode(struct, offsetOf("tick"), "void *", tick);
  koffi.encode(struct, offsetOf("release_next"), "void *", release);
  const bound = bindDefinitionSynchronously(struct, contract.description) as unknown as BoundDefinition;
  return { declaration: { importName: "written" }, described: new Map([["weivel.host", bound]]) } as unknown as LoadedLibrary;
}
