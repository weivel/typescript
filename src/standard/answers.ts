import koffi from "koffi";
import type { Status } from "../core/constants.js";
import { readStrings, type DecodedList, type NativePointer } from "../core/memory.js";
import type { Manifest } from "../core/values.js";
import { FunctionKind, StandardRefusalCode, type IdentityKind } from "./constants.js";
import { standardStructs, type StandardStructName } from "./declarations.js";
import { optionalTextForC, textForC } from "../core/text.js";
import { copyManifestView } from "./manifest.js";

type DecodedFields = Record<string, unknown>;

/** A refusal as the standard answered it, its `path` exactly as the standard wrote it. */
export interface StandardRefusal {
  readonly code: StandardRefusalCode;
  readonly detail: string | null;
  readonly fix: string | null;
  /** The field refused, as `services.provides[0].attributes["a.b"]`; empty for the whole document. */
  readonly path: string;
}

/** What one call of the standard answered: its status, its value on OK, and its refusal when it made one. */
export interface StandardAnswer<Value> {
  readonly status: Status;
  readonly value: Value | undefined;
  readonly refusal: StandardRefusal | undefined;
}

/** A loaded manifest's answer: beside the refusal, every field validation found wrong, in the standard's order. */
export interface ManifestAnswer extends StandardAnswer<Manifest> {
  readonly paths: readonly string[];
  /**
   * The weivel implementation the manifest says loads the plugin, kept beside it since the core's manifest has no
   * place for it; set on OK.
   */
  readonly language: string | undefined;
}

export interface ValidationOptions {
  /** The host's well-known service ids for rule V2; left out, V2 is not applied. */
  readonly wellKnownServices?: readonly string[];
}

/** A repository identity taken apart: a local one's `name` or a git one's root `commit` in hex, the other null. */
export interface Identity {
  readonly kind: IdentityKind;
  readonly name: string | null;
  readonly commit: string | null;
  readonly segments: readonly string[];
}

export interface DiscoveredPlugin {
  /** The manifest as the standard loaded it, with no identity: the identity file's id is the host's to set. */
  readonly manifest: Manifest;
  /** The weivel implementation the manifest says loads the plugin. */
  readonly language: string;
  readonly manifestPath: string;
  readonly identityPath: string | null;
  readonly identityId: string | null;
  readonly repositoryName: string | null;
  readonly identity: Identity | null;
  readonly entryPath: string | null;
  readonly entryPresent: boolean;
}

export interface DiscoveryFailure {
  readonly file: string;
  readonly refusal: StandardRefusal;
}

/** One scan of a directory, plugins and failures in the standard's order. */
export interface Discovery {
  readonly plugins: readonly DiscoveredPlugin[];
  readonly failures: readonly DiscoveryFailure[];
}

/** One bytes function: opaque bytes in, opaque bytes out. */
export interface LibraryFunction {
  readonly name: string;
  readonly symbol: string;
  /** The process facts the function reads, as ContextFact bits. */
  readonly context: number;
}

export interface LibraryService {
  readonly id: string;
  /** Its bytes functions; none for a service of one definition, which the library's text describes. */
  readonly functions: readonly LibraryFunction[];
  /** The revision of the service's contract the library serves, from 1. */
  readonly revision: number;
  /** Whether the library offers it to the host that loads it and to no plugin; left out for one plugins may reach. */
  readonly hostOnly?: true;
}

/** A contract a library publishes for plugins to implement under a capability, described in the library's text. */
export interface LibraryContract {
  readonly capability: string;
  /** The revision of the contract the library publishes, from 1. */
  readonly revision: number;
}

/** A contract whose definitions are made for each plugin while a host runs, described in the library's text. */
export interface LibraryMadeAtRunTime {
  readonly id: string;
  /** The revision of the contract the library makes, from 1. */
  readonly revision: number;
}

/** A library's declaration as the standard read it. */
export interface LibraryDeclaration {
  readonly importName: string;
  readonly version: string;
  /** The symbol that frees what the bytes functions answer; null when every service is a definition. */
  readonly release: string | null;
  readonly services: readonly LibraryService[];
  /** The contracts it publishes, in the declaration's order; left out for a declaration publishing none. */
  readonly contracts?: readonly LibraryContract[];
  /** The contracts whose definitions it makes at run time; left out for a declaration listing none. */
  readonly madeAtRunTime?: readonly LibraryMadeAtRunTime[];
  /** The symbol answering the text every definition and contract is described in; left out when it has neither. */
  readonly describedBy?: string;
}

export function decodeStandardStruct(pointer: object, name: StandardStructName): DecodedFields {
  return koffi.decode(pointer, standardStructs[name]) as DecodedFields;
}

/** Reads a decoded weivel_standard_refusal; an empty one, code NONE, is no refusal. */
export function readStandardRefusal(fields: DecodedFields): StandardRefusal | undefined {
  if (fields.code === StandardRefusalCode.None) {
    return undefined;
  }
  return {
    code: fields.code as StandardRefusalCode,
    detail: fields.detail as string | null,
    fix: fields.fix as string | null,
    path: (fields.path as string | null) ?? "",
  };
}

/** Reads an array whose elements never grow, at this layer's own stride, as the standard's headers require. */
function readFixedElements(items: NativePointer, count: number, name: StandardStructName): DecodedFields[] {
  if (items === null) {
    return [];
  }
  const stride = koffi.sizeof(standardStructs[name]);
  return Array.from({ length: count }, (_, index) => koffi.decode(items, index * stride, standardStructs[name]) as DecodedFields);
}

function readBytesAsText(pointer: NativePointer, length: number): string | null {
  if (pointer === null) {
    return null;
  }
  const bytes = koffi.decode(pointer, 0, "uint8_t", length) as number[];
  return Buffer.from(bytes).toString("utf8");
}

export function readIdentity(fields: DecodedFields): Identity {
  return {
    kind: fields.kind as IdentityKind,
    name: readBytesAsText(fields.name as NativePointer, Number(fields.name_length)),
    commit: fields.commit as string | null,
    segments: readStrings({ items: fields.segments as NativePointer, count: Number(fields.segment_count) } as DecodedList),
  };
}

/** What this layer reads of a weivel_standard_manifest the standard answered. */
export interface ManifestReader {
  view(manifest: object): object;
  language(manifest: object): string | null;
}

function readDiscoveredPlugin(fields: DecodedFields, reader: ManifestReader): DiscoveredPlugin {
  const identityPath = fields.identity_path as string | null;
  return {
    manifest: copyManifestView(reader.view(fields.manifest as object)),
    language: reader.language(fields.manifest as object)!,
    manifestPath: fields.manifest_path as string,
    identityPath,
    identityId: fields.identity_id as string | null,
    repositoryName: fields.repository_name as string | null,
    identity: identityPath === null ? null : readIdentity(fields.identity as DecodedFields),
    entryPath: fields.entry_path as string | null,
    entryPresent: fields.entry_present === 1,
  };
}

function readDiscoveryFailure(fields: DecodedFields): DiscoveryFailure {
  return { file: fields.file as string, refusal: readStandardRefusal(fields.refusal as DecodedFields)! };
}

export function readDiscovery(fields: DecodedFields, reader: ManifestReader): Discovery {
  return {
    plugins: readFixedElements(
      fields.plugins as NativePointer,
      Number(fields.plugin_count),
      "weivel_standard_discovered_plugin",
    ).map((plugin) => readDiscoveredPlugin(plugin, reader)),
    failures: readFixedElements(
      fields.failures as NativePointer,
      Number(fields.failure_count),
      "weivel_standard_discovery_failure",
    ).map(readDiscoveryFailure),
  };
}

function readLibraryFunction(fields: DecodedFields): LibraryFunction {
  return {
    name: fields.name as string,
    symbol: fields.symbol as string,
    context: fields.context as number,
  };
}

function readLibraryService(fields: DecodedFields): LibraryService {
  return {
    id: fields.id as string,
    functions: readFixedElements(
      fields.functions as NativePointer,
      Number(fields.function_count),
      "weivel_standard_library_function",
    ).map(readLibraryFunction),
    revision: fields.revision as number,
    ...(fields.host_only === 0 ? {} : { hostOnly: true as const }),
  };
}

export function readLibrary(fields: DecodedFields): LibraryDeclaration {
  const described = fields.described_by as string | null;
  const made = readFixedElements(
    fields.made_at_run_time as NativePointer,
    Number(fields.made_at_run_time_count),
    "weivel_standard_library_made",
  );
  return {
    importName: fields.import_name as string,
    version: fields.version as string,
    release: fields.release as string | null,
    services: readFixedElements(
      fields.services as NativePointer,
      Number(fields.service_count),
      "weivel_standard_library_service",
    ).map(readLibraryService),
    contracts: readFixedElements(
      fields.contracts as NativePointer,
      Number(fields.contract_count),
      "weivel_standard_library_contract",
    ).map((contract) => ({ capability: contract.capability as string, revision: contract.revision as number })),
    ...(made.length === 0 ? {} : { madeAtRunTime: made.map(({ id, revision }) => ({ id: id as string, revision: revision as number })) }),
    ...(described === null ? {} : { describedBy: described }),
  };
}

/** A list the standard reads as a pointer and a count: NULL for an empty one. */
function listed<Item, Encoded>(items: readonly Item[], encode: (item: Item) => Encoded): Encoded[] | null {
  return items.length === 0 ? null : items.map(encode);
}

/**
 * A declaration as the standard takes it.
 *
 * @throws EmbeddedNulError for a text C would read cut short.
 */
export function encodeLibrary(declaration: LibraryDeclaration): Record<string, unknown> {
  const contracts = declaration.contracts ?? [];
  const made = declaration.madeAtRunTime ?? [];
  return {
    size: koffi.sizeof(standardStructs.weivel_standard_library),
    import_name: textForC(declaration.importName),
    version: textForC(declaration.version),
    release: optionalTextForC(declaration.release),
    services: listed(declaration.services, (service) => ({
      id: textForC(service.id),
      functions: listed(service.functions, ({ name, symbol, context }) => ({ name: textForC(name), symbol: textForC(symbol), kind: FunctionKind.Bytes, context })),
      function_count: service.functions.length,
      revision: service.revision,
      host_only: service.hostOnly === true ? 1 : 0,
    })),
    service_count: declaration.services.length,
    storage: null,
    contracts: listed(contracts, ({ capability, revision }) => ({ capability: textForC(capability), revision })),
    contract_count: contracts.length,
    described_by: optionalTextForC(declaration.describedBy),
    made_at_run_time: listed(made, ({ id, revision }) => ({ id: textForC(id), revision })),
    made_at_run_time_count: made.length,
  };
}

/** One contract of a library's text. */
export interface ReadContract {
  readonly id: string;
  readonly revision: number;
  /** The symbol answering its definition; left out for one no function of the library answers. */
  readonly answeredBy?: string;
  /** Its `weivel_standard_description`, which lives until the contracts it was read with are released. */
  readonly description: object;
}

function readContract(fields: DecodedFields): ReadContract {
  const answeredBy = fields.answered_by as string | null;
  return {
    id: fields.id as string,
    revision: fields.revision as number,
    ...(answeredBy === null ? {} : { answeredBy }),
    description: fields.description as object,
  };
}

/** The `count` contracts the standard answered at `items`; none for NULL. */
export function readContractEntries(items: NativePointer, count: number): ReadContract[] {
  return readFixedElements(items, count, "weivel_standard_contract").map(readContract);
}

export function readMirrorTemplates(fields: DecodedFields): string[] {
  return readStrings({ items: fields.templates as NativePointer, count: Number(fields.count) } as DecodedList);
}
