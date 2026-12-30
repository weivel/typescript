import { existsSync } from "node:fs";
import koffi from "koffi";
import { Status } from "../core/constants.js";
import { copyBytesAt } from "../core/memory.js";
import { optionalTextForC, textForC } from "../core/text.js";
import type { PublishedContract } from "../context/state.js";
import type { LibraryDeclaration, LibraryFunction as DeclaredFunction, ReadContract } from "../standard/index.js";
import { bindDescribed, LibraryCalls, type BlockingCalls, type BoundDefinition } from "./description/definition.js";
import { HandleHoldings } from "./description/handles.js";
import { DescribedReturn } from "./description/layout.js";
import { enumsByName } from "./description/enums.js";
import type { CallTracking } from "./description/operations.js";
import { descriptionPointerOf, readDescription, type Description } from "./description/reader.js";
import type { LibraryFunction, LibraryService } from "./model.js";

type NativeFunction = (...parameters: unknown[]) => unknown;

const bytesParameters = ["const void *", "size_t", "_Out_ void **", "_Out_ size_t *"];
const statusOk = 0;

/** A bytes function's answer other than 0: its status, its body as bytes, and the body's text where it is UTF-8. */
export class LibraryCallError extends Error {
  readonly status: number;
  readonly symbol: string;
  readonly body: Uint8Array;
  /** The body read as UTF-8, or undefined when it is not UTF-8. */
  readonly text: string | undefined;

  constructor(symbol: string, status: number, body: Uint8Array) {
    const text = utf8TextOf(body);
    super(`${symbol} answered status ${status}: ${describeBody(body, text)}`);
    this.name = "LibraryCallError";
    this.status = status;
    this.symbol = symbol;
    this.body = body;
    this.text = text;
  }
}

/** A call to a function of a library that has been unloaded, refused before it reaches unmapped code. */
export class LibraryUnloadedError extends Error {
  readonly symbol: string;

  constructor(symbol: string) {
    super(`${symbol} belongs to a library that has been unloaded.`);
    this.name = "LibraryUnloadedError";
    this.symbol = symbol;
  }
}

/** A load that ran out of memory where the platform could not go on, as a reader answering OUT_OF_MEMORY: never the caller's mistake. */
export class OutOfMemoryError extends Error {
  constructor(what: string) {
    super(`${what} ran out of memory.`);
    this.name = "OutOfMemoryError";
  }
}

interface LoadState {
  /** Whether a bytes function may still be called: false from the unload on, though the binary may stay open. */
  openToCalls: boolean;
  /** Whether the binary is still open, so a described definition, which its holders keep past the unload, may be called. */
  binaryOpen: boolean;
  /** Whether the binary is still mapped, so a provider's release may still run after the binary closed to calls. */
  mapped: boolean;
  /** How many calls run inside the binary, or wait for a thread to. */
  running: number;
  /** Called once `running` falls to 0, while the binary waits to be closed under the calls still running. */
  whenIdle: (() => void) | undefined;
}

/** Counts a load's calls, calling its `whenIdle` once the last of them has returned. */
function callTrackingOf(state: LoadState): CallTracking {
  return {
    begin: () => {
      state.running += 1;
    },
    end: () => {
      state.running -= 1;
      if (state.running === 0) {
        state.whenIdle?.();
      }
    },
  };
}

/** What a reader answered: its value where the status is OK, or another status with the refusal saying why. */
export interface ReaderAnswer<Value> {
  readonly status: number;
  readonly value: Value | undefined;
  readonly refusal: { readonly detail: string | null; readonly fix: string | null; readonly path: string } | undefined;
}

/** Checks one description before the host reads anything of it, as weivel_standard_description_check does. */
export type DescriptionCheck = (description: object) => ReaderAnswer<undefined>;

/**
 * Reads the text a library carries its contracts in, and checks a description no text holds. The host never loads the
 * standard itself, so its caller hands it the standard's: a `Standard` is one.
 */
export interface ContractsReader {
  /** Reads a text, copying what it keeps of it; the host releases what it answers. */
  readContracts(text: Uint8Array): ReaderAnswer<LibraryContracts>;
  checkDescription(description: object): ReaderAnswer<undefined>;
}

/**
 * The contracts of one library's text. The host keeps them until the library's binary is unmapped, so every
 * description they answer lives as long as anything bound through it can be called.
 */
export interface LibraryContracts {
  /** Whether `declaration` and the text say the same. */
  check(declaration: LibraryDeclaration): ReaderAnswer<undefined>;
  /**
   * Whether each definition the library answered is the one its text describes: for each of the declaration's services,
   * in their order, what its function answered, null for NULL and for a service of bytes functions.
   */
  checkDefinitions(declaration: LibraryDeclaration, definitions: readonly (object | null)[]): ReaderAnswer<undefined>;
  named(id: string): ReadContract | undefined;
  release(): void;
}

function utf8TextOf(body: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return undefined;
  }
}

function describeBody(body: Uint8Array, text: string | undefined): string {
  if (body.length === 0) {
    return "and no text saying why";
  }
  return text ?? `and ${body.length} bytes that are not UTF-8`;
}

function copyBody(pointer: object | null, length: number): Uint8Array {
  if (pointer === null || length === 0) {
    return new Uint8Array(0);
  }
  return copyBytesAt(pointer, length);
}

/** Binds `symbol` through koffi as the bytes ABI of weivel_standard_function_kind, with nothing of the layer around it. */
export function bindBareBytesFunction(library: koffi.IKoffiLib, symbol: string): NativeFunction {
  return library.func(symbol, "int32_t", bytesParameters) as NativeFunction;
}

function bindFunction(library: koffi.IKoffiLib, symbol: string, release: NativeFunction, state: LoadState): LibraryFunction {
  const native = bindBareBytesFunction(library, symbol);
  return (input) => {
    if (!state.openToCalls) {
      throw new LibraryUnloadedError(symbol);
    }
    const output: (object | null)[] = [null];
    const outputLength: number[] = [0];
    const status = native(input, input.length, output, outputLength) as number;
    let body: Uint8Array;
    try {
      body = copyBody(output[0] ?? null, Number(outputLength[0]));
    } finally {
      if (output[0] !== null) {
        release(output[0]);
      }
    }
    if (status !== statusOk) {
      throw new LibraryCallError(symbol, status, body);
    }
    return body;
  };
}

function bindService(
  library: koffi.IKoffiLib,
  functions: readonly DeclaredFunction[],
  release: NativeFunction,
  state: LoadState,
): LibraryService {
  return Object.fromEntries(
    functions.map((declared) => [declared.name, bindFunction(library, declared.symbol, release, state)]),
  );
}

/** A definition's struct at the library's own address, never a copy of it. */
export interface LibraryDefinition {
  /** The import name of the library it came from. */
  readonly library: string;
  /** The struct's address, as koffi carries a pointer. */
  readonly pointer: object;
}

/** A declared service without functions is one definition, which the library's text describes. */
export function isDefinition(service: { readonly functions: readonly unknown[] }): boolean {
  return service.functions.length === 0;
}

type PointerSymbol = () => object | null;

/** @throws Error, the caller's mistake, when the library does not export `symbol`. */
function callSymbol(library: koffi.IKoffiLib, importName: string, symbol: string): object | null {
  let bound: PointerSymbol;
  try {
    bound = library.func(textForC(symbol), "void *", []) as PointerSymbol;
  } catch (error) {
    throw new Error(`The library ${importName} does not export ${symbol}.`, { cause: error });
  }
  return bound();
}

/** How much of a text is looked at before its end is looked for further on: no page smaller than this is ever mapped. */
const textStep = 4096;

/**
 * The bytes of the NUL-terminated text at `pointer`, copied.
 *
 * @implNote koffi reads a text as UTF-8 and mends what is none, so the reader would judge another text than the library
 * carries. A step ends where a page may end, so nothing past the text's own last page is read.
 */
function textBytesAt(pointer: object): Uint8Array {
  const steps: Uint8Array[] = [];
  let from = 0;
  let length = textStep - Number(koffi.address(pointer) % BigInt(textStep));
  for (;;) {
    const step = copyBytesAt(pointer, length, from);
    const end = step.indexOf(0);
    if (end !== -1) {
      return Buffer.concat([...steps, step.subarray(0, end)]);
    }
    steps.push(step);
    from += length;
    length = textStep;
  }
}

/**
 * The value of an OK answer.
 *
 * @param about what was asked about, as an error names it.
 * @throws Error, the caller's mistake, naming where and why the reader refused; OutOfMemoryError for OUT_OF_MEMORY.
 */
function valueOf<Value>(answer: ReaderAnswer<Value>, about: string): Value | undefined {
  if (answer.status === Status.OutOfMemory) {
    throw new OutOfMemoryError(`The reading of ${about}`);
  }
  if (answer.status !== statusOk) {
    const { path, detail, fix } = answer.refusal ?? { path: "", detail: `status ${answer.status}`, fix: null };
    throw new Error(`The reader refused ${about} at \`${path}\`: ${detail}${fix === null ? "" : `. Fix: ${fix}`}`);
  }
  return answer.value;
}

/**
 * Reads the library's text and compares the declaration with it, answering undefined for a library that carries none.
 *
 * @throws Error, the caller's mistake, for no `reader`, a text the library does not export, one that is NULL or one the
 * reader refuses alone or beside the declaration.
 */
function readText(library: koffi.IKoffiLib, declaration: LibraryDeclaration, reader: ContractsReader | undefined): LibraryContracts | undefined {
  if (declaration.describedBy === undefined) {
    return undefined;
  }
  const { importName, describedBy } = declaration;
  if (reader === undefined) {
    throw new Error(`The library ${importName} carries its contracts in a text, and the host was given no contractsReader.`);
  }
  const text = callSymbol(library, importName, describedBy);
  if (text === null) {
    throw new Error(`${importName}'s text ${describedBy} answered NULL.`);
  }
  const contracts = valueOf(reader.readContracts(textBytesAt(text)), importName)!;
  try {
    valueOf(contracts.check(declaration), importName);
  } catch (error) {
    contracts.release();
    throw error;
  }
  return contracts;
}

/** One definition the library answered, and its contract. */
interface AnsweredDefinition {
  readonly definition: LibraryDefinition;
  readonly contract: ReadContract;
}

/**
 * Calls the function of each definition once and has each held to the text before anything of it is read.
 *
 * @throws Error, the caller's mistake, for a function the library does not export, or a definition the reader refuses.
 */
function answeredDefinitions(library: koffi.IKoffiLib, declaration: LibraryDeclaration, contracts: LibraryContracts): Map<string, AnsweredDefinition> {
  const { importName } = declaration;
  const described = declaration.services.map((service) => (isDefinition(service) ? contracts.named(service.id) : undefined));
  const pointers = described.map((contract) => (contract === undefined ? null : callSymbol(library, importName, contract.answeredBy ?? "")));
  valueOf(contracts.checkDefinitions(declaration, pointers), importName);
  const answered = new Map<string, AnsweredDefinition>();
  described.forEach((contract, at) => {
    if (contract !== undefined) {
      answered.set(contract.id, { definition: Object.freeze({ library: importName, pointer: pointers[at]! }), contract });
    }
  });
  return answered;
}

/**
 * The operations an implementation of a contract offers: every one of the first shape answering a status, in the
 * description's order, never a release. One past the first shape was added by a later revision.
 */
function contractOperations(description: Description): readonly string[] {
  const firstShape = description.types.find((type) => type.name === description.definition)?.firstShape ?? 0;
  const owed = description.operations.filter((operation) => operation.returns === DescribedReturn.Status && operation.offset < firstShape);
  return Object.freeze(owed.map((operation) => operation.name));
}

/**
 * A contract's description as the contexts publish it: its operations and its enums, copied, and its address for as long
 * as the library is mapped.
 */
function publishedContract(importName: string, description: Description, state: LoadState): PublishedContract {
  const address = descriptionPointerOf(description)!;
  return {
    operations: contractOperations(description),
    enums: enumsByName(description),
    description,
    get pointer(): object {
      if (!state.mapped) {
        throw new LibraryUnloadedError(`The description of ${description.definition} in ${importName}`);
      }
      return address;
    },
  };
}

/** Reads every contract a declaration publishes, by capability. */
function readContracts(declaration: LibraryDeclaration, contracts: LibraryContracts | undefined, state: LoadState): Map<string, PublishedContract> {
  return new Map(
    (declaration.contracts ?? []).map(({ capability }) => {
      const contract = contracts!.named(capability)!;
      return [capability, publishedContract(declaration.importName, readDescription(contract.description), state)] as const;
    }),
  );
}

/**
 * Binds every definition from its contract's description.
 *
 * @throws Error, the caller's mistake, for a description whose layout this platform disagrees with.
 */
function bindDefinitions(
  answered: ReadonlyMap<string, AnsweredDefinition>,
  check: DescriptionCheck | undefined,
  binding: { holdings: HandleHoldings; state: LoadState; libraryCalls: LibraryCalls | undefined },
): Map<string, BoundDefinition> {
  return new Map(
    [...answered].map(([id, { definition, contract }]) => [
      id,
      bindDescribed({
        definition,
        description: readDescription(contract.description),
        holdings: binding.holdings,
        isOpen: () => binding.state.binaryOpen,
        canRelease: () => binding.state.mapped,
        calls: callTrackingOf(binding.state),
        ...(check === undefined ? {} : { check }),
        ...(binding.libraryCalls === undefined ? {} : { libraryCalls: binding.libraryCalls }),
      }),
    ]),
  );
}

/** @throws Error, the caller's mistake, when the library does not export its release or a symbol a bytes function names. */
function bindBytesServices(library: koffi.IKoffiLib, declaration: LibraryDeclaration, state: LoadState): Map<string, LibraryService> {
  try {
    const release = declaration.release === null ? undefined : (library.func(declaration.release, "void", ["void *"]) as NativeFunction);
    const bytesServices = declaration.services.filter((service) => !isDefinition(service));
    return new Map(bytesServices.map((service) => [service.id, bindService(library, service.functions, release!, state)] as const));
  } catch (error) {
    throw new Error(`The library ${declaration.importName} does not export every symbol it declares.`, { cause: error });
  }
}

export interface BoundLibrary {
  readonly services: ReadonlyMap<string, LibraryService>;
  /** Each definition service, by id, as the object its description binds. */
  readonly described: ReadonlyMap<string, BoundDefinition>;
  /** Each contract the library publishes, by capability. */
  readonly contracts: ReadonlyMap<string, PublishedContract>;
  /** Counts a definition service as registered, so the binary stays open until `released` is called for it. */
  awaitRelease(id: string): void;
  /** Says every holding of a definition service has ended since it was unregistered, or that it never was registered. */
  released(id: string): void;
  /**
   * Refuses every later bytes call, releases every handle a definition answered and nobody released, each freed once the
   * calls it was handed to have returned, and closes the binary once no definition service awaits its release.
   */
  unload(): void;
  /** Closes the binary now, whatever still awaits its release; a later call does nothing. */
  close(): void;
}

/**
 * Closes a library's binary once it is unloaded and every definition service it registered has had every holding
 * released, whichever ends last.
 *
 * @implNote A bytes answer and a described answer are copied into JavaScript memory and released before their call
 * settles, so nothing the library answered outlives a call but a handle or an answer carrying a definition, which the
 * unload releases, each freed once no call it was handed to is left. A blocking call may still run, or wait for
 * a thread to, or a call may itself have asked for the unload through a definition it was handed, when this decides, so the binary is then closed to every new call at once and unmapped once
 * the last such call has returned, and everything it held is freed.
 */
class BinaryClosing {
  readonly #awaiting = new Set<string>();
  #unloaded = false;
  #closed = false;

  constructor(
    readonly library: koffi.IKoffiLib,
    readonly state: LoadState,
    readonly holdings: HandleHoldings,
    readonly libraryCalls: LibraryCalls | undefined,
    readonly contracts: LibraryContracts | undefined,
    readonly onClosed: () => void,
  ) {}

  awaitRelease(id: string): void {
    this.#awaiting.add(id);
  }

  released(id: string): void {
    this.#awaiting.delete(id);
    this.#closeIfFree();
  }

  unload(): void {
    this.state.openToCalls = false;
    this.#unloaded = true;
    try {
      this.holdings.releaseAll();
    } finally {
      this.#closeIfFree();
    }
  }

  close(): void {
    this.state.openToCalls = false;
    if (!this.#closed) {
      this.holdings.releaseAll();
      this.#closed = true;
      this.state.binaryOpen = false;
      if (this.state.running === 0) {
        this.#unmap();
      } else {
        this.state.whenIdle = () => this.#unmap();
      }
    }
  }

  #unmap(): void {
    this.state.whenIdle = undefined;
    this.state.mapped = false;
    this.libraryCalls?.release();
    this.contracts?.release();
    this.library.unload();
    this.onClosed();
  }

  #closeIfFree(): void {
    if (this.#unloaded && this.#awaiting.size === 0) {
      this.close();
    }
  }
}

/** @throws EmbeddedNulError for a path or symbol the C loader would read cut short. */
function refuseTextsCutShort(path: string, declaration: LibraryDeclaration): void {
  textForC(path);
  optionalTextForC(declaration.release);
  optionalTextForC(declaration.describedBy);
  declaration.services.forEach((service) => service.functions.forEach((declared) => textForC(declared.symbol)));
}

/**
 * Loads a library of a declaration the layer accepted: reads its text and compares the declaration with it, calls each
 * definition's function once and compares what it answered with the text, then looks up its release and bytes functions,
 * and binds each service.
 *
 * @param onClosed called once the binary is closed.
 * @throws Error, the caller's mistake, when the file is missing, does not export a symbol the declaration or the text
 * names, carries a text on a host given no `reader`, or is refused by the reader or by this platform's layout;
 * OutOfMemoryError for a reader answering OUT_OF_MEMORY; the binary is closed again before it throws.
 */
export function bindLibrary(
  path: string,
  declaration: LibraryDeclaration,
  onClosed: () => void = () => {},
  reader?: ContractsReader,
  blockingCalls?: BlockingCalls,
): BoundLibrary {
  refuseTextsCutShort(path, declaration);
  if (!existsSync(path)) {
    throw new Error(`The library ${declaration.importName} is not at ${path}.`);
  }
  const library = koffi.load(path);
  const state: LoadState = { openToCalls: true, binaryOpen: true, mapped: true, running: 0, whenIdle: undefined };
  const holdings = new HandleHoldings();
  const libraryCalls = blockingCalls === undefined ? undefined : new LibraryCalls(blockingCalls);
  let text: LibraryContracts | undefined;
  let services: Map<string, LibraryService>;
  let described: Map<string, BoundDefinition>;
  let contracts: Map<string, PublishedContract>;
  try {
    text = readText(library, declaration, reader);
    const answered = text === undefined ? new Map<string, AnsweredDefinition>() : answeredDefinitions(library, declaration, text);
    services = bindBytesServices(library, declaration, state);
    const check = reader === undefined ? undefined : (description: object) => reader.checkDescription(description);
    described = bindDefinitions(answered, check, { holdings, state, libraryCalls });
    contracts = readContracts(declaration, text, state);
  } catch (error) {
    text?.release();
    library.unload();
    throw error;
  }
  const closing = new BinaryClosing(library, state, holdings, libraryCalls, text, onClosed);
  return {
    services,
    described,
    contracts,
    awaitRelease: (id) => closing.awaitRelease(id),
    released: (id) => closing.released(id),
    unload: () => closing.unload(),
    close: () => closing.close(),
  };
}
