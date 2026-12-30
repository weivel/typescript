import koffi from "koffi";
import { rememberDescribedEnums, type DescribedEnums } from "../../context/described-enums.js";
import { Status } from "../../core/constants.js";
import { LibraryUnloadedError, OutOfMemoryError, type DescriptionCheck, type LibraryDefinition } from "../libraries.js";
import { enumsByName } from "./enums.js";
import type { CallMemory } from "./arena.js";
import { HandleHoldings } from "./handles.js";
import { DescribedKind, DescribedReturn } from "./layout.js";
import { HandedInShape } from "./handed-in.js";
import { DefinitionStock, type MadeDefinition, type ReusedDefinitions } from "./made-definitions.js";
import { DescribedLayouts, DescriptionLayoutError, type LaidOutType } from "./layouts.js";
import { OperationCall, ReleaseCall, type CallTracking, type OperationInput, type OperationTarget, type PoolArguments, type PoolCall } from "./operations.js";
import { contentOf, descriptionPointerOf, readDescription, type Description } from "./reader.js";
import type { CarriedDefinition, StructContext } from "./structs.js";

/**
 * A described definition as a plugin sees it: one async method per operation of the definition, named as the
 * operation, taking an object of its inputs by parameter name.
 */
export type BoundDefinition = Readonly<Record<string, (input?: OperationInput) => Promise<unknown>>>;

/**
 * A described definition bound to be called where it runs to its end: each operation the description does not mark
 * blocking answers, or throws, before it returns; a blocking one still answers a promise.
 */
export type SynchronousBoundDefinition = Readonly<Record<string, (input?: OperationInput) => unknown>>;

const boundRevisions = new WeakMap<object, number>();

/** The revision of its contract a bound object's provider was built with, as its description says it; 0 for none stated. */
export function revisionOf(bound: BoundDefinition): number {
  return boundRevisions.get(bound) ?? 0;
}

const boundAddresses = new WeakMap<object, LibraryDefinition>();
const blockingNames = new WeakMap<object, readonly string[]>();

/** The library and the very struct a bound definition stands for, or undefined for any other object. */
export function boundDefinitionOf(object: unknown): LibraryDefinition | undefined {
  return typeof object === "object" && object !== null ? boundAddresses.get(object) : undefined;
}

/**
 * The operations of a bound definition that its description marks blocking, in the order the description lists its
 * operations, each of which runs away from the calling thread; undefined for anything but a bound definition.
 */
export function blockingOperationsOf(object: unknown): readonly string[] | undefined {
  return typeof object === "object" && object !== null ? blockingNames.get(object) : undefined;
}

const unofferedNames = new WeakMap<object, ReadonlySet<string>>();

/** Whether the provider behind a bound definition offers `operation`: its struct is long enough and holds a function. */
export function offersOperation(bound: BoundDefinition, operation: string): boolean {
  return bound[operation] !== undefined && unofferedNames.get(bound)?.has(operation) !== true;
}

const noTracking: CallTracking = { begin() {}, end() {} };

export interface DefinitionToBind {
  readonly definition: LibraryDefinition;
  readonly description: Description;
  readonly holdings: HandleHoldings;
  /** Whether the binary is still open, so a call may reach it. */
  readonly isOpen: () => boolean;
  /** Whether the binary is still mapped, so a provider's release may run; `isOpen` when absent. */
  readonly canRelease?: () => boolean;
  /** Counts the blocking calls; nothing counts them when absent. */
  readonly calls?: CallTracking;
  /** The standard's check, run over a description carried beside a definition before it is bound; none when absent. */
  readonly check?: DescriptionCheck;
  /** The library's calls on the standard's pool, for `@blocking` operations; koffi's worker when absent. */
  readonly libraryCalls?: LibraryCalls;
}

/**
 * One call on the standard's pool: the memory it reads and answers in, and the call itself. Memory freed by nobody, as
 * when the JavaScript that began the call ended before it returned, goes once the call returned, never before.
 */
export interface BlockingCall extends CallMemory {
  /** Calls `operation` of the definition at `definition`, once; a promise of the status it returned. */
  invoke(calls: bigint, definition: bigint, operation: number, parameters: PoolArguments): Promise<number>;
}

/**
 * The standard's pool, which a host given the standard hands its bindings, so a `@blocking` operation never runs on
 * libuv's thread pool (records spec 10.7, B2).
 */
export interface BlockingCalls {
  /** The standard's prepared calls of the description at `description`, or undefined when it cannot prepare them. */
  prepare(description: object): bigint | undefined;
  /** Begins one call. @throws Error once the pool takes no more. */
  begin(): BlockingCall;
  /** A C definition of the checked `description`, for what JavaScript hands in. @throws Error when it cannot be made. */
  makeDefinition(description: object): MadeDefinition;
  /** Frees prepared calls, once no call through them runs or may still start. */
  release(calls: bigint): void;
}

/**
 * The prepared calls of one definition described beside it, made at its first pool call from the description its own
 * answer holds and freed with that answer.
 *
 * @implNote Its binding is shared by every description that says the same, and the one it was first made from may be
 * freed, or its library unloaded, long before this answer, so no prepared call is ever shared with it.
 */
class CarriedCalls {
  #prepared: { readonly calls: bigint | undefined } | undefined;

  constructor(
    readonly description: Description,
    readonly blockingCalls: BlockingCalls,
  ) {}

  get(): bigint | undefined {
    this.#prepared ??= { calls: this.blockingCalls.prepare(descriptionPointerOf(this.description)!) };
    return this.#prepared.calls;
  }

  release(): void {
    const calls = this.#prepared?.calls;
    this.#prepared = undefined;
    if (calls !== undefined) {
      this.blockingCalls.release(calls);
    }
  }
}

/**
 * The prepared calls of the definitions one library serves, and of those these nest, each made at its first pool call
 * from the library's own description of it, and the definitions made for what is handed to any of them.
 *
 * @implNote Freeing them reads that description, and none may be freed while a call through it may still start, so they
 * go once the library is closed to calls and the last has returned, just before its binary is unmapped.
 */
export class LibraryCalls {
  readonly #prepared = new Map<Description, bigint | undefined>();
  /** Shared by the definitions its answers carry. */
  readonly definitions: DefinitionStock;

  constructor(readonly blockingCalls: BlockingCalls) {
    this.definitions = new DefinitionStock((description) => blockingCalls.makeDefinition(description));
  }

  get(description: Description): bigint | undefined {
    if (!this.#prepared.has(description)) {
      const pointer = descriptionPointerOf(description);
      this.#prepared.set(description, pointer === undefined ? undefined : this.blockingCalls.prepare(pointer));
    }
    return this.#prepared.get(description);
  }

  release(): void {
    const prepared = [...this.#prepared.values()];
    this.#prepared.clear();
    prepared.forEach((calls) => {
      if (calls !== undefined) {
        this.blockingCalls.release(calls);
      }
    });
  }
}

/** A definition's description where its struct lies now, and the calls prepared for it when an answer carried both. */
interface DescribedHere {
  readonly description: Description;
  readonly carriedCalls?: CarriedCalls;
}

/** What one bound definition shares with what it was got from: a library, or the answer that carried it. */
interface BindingEnvironment {
  /** The import name of the library, or undefined for a definition a host bound itself. */
  readonly library: string | undefined;
  /** Where every answer and handle got through the definition is held until it is released. */
  readonly holdings: HandleHoldings;
  readonly isOpen: () => boolean;
  readonly canRelease: () => boolean;
  readonly calls: CallTracking;
  readonly check: DescriptionCheck | undefined;
  readonly libraryCalls?: LibraryCalls;
}

/**
 * What a definition an answer carried lives in, with everything got through it: its calls counted, each one
 * counted in what it was got from too, and its answers and handles held, so the carrying answer is released only
 * once all of that has ended.
 */
class CarriedScope implements CallTracking {
  readonly holdings: HandleHoldings;
  live = true;
  #running = 0;
  #whenIdle: (() => void) | undefined;

  constructor(
    readonly parent: CallTracking,
    parentHoldings: HandleHoldings,
  ) {
    this.holdings = parentHoldings.child();
  }

  begin(): void {
    this.#running += 1;
    this.parent.begin();
  }

  end(): void {
    this.#running -= 1;
    try {
      if (this.#running === 0 && this.#whenIdle !== undefined) {
        const idle = this.#whenIdle;
        this.#whenIdle = undefined;
        idle();
      }
    } finally {
      this.parent.end();
    }
  }

  /**
   * Refuses every new call at once; once every running call has returned, releases what was got through the
   * definition, then calls `then` once all of that is freed.
   */
  close(then: () => void): void {
    this.live = false;
    const finish = (): void => this.holdings.releaseAll(then);
    if (this.#running === 0) {
      finish();
    } else {
      this.#whenIdle = finish;
    }
  }
}

const pointerSize = koffi.sizeof("void *");

/** The context the definition's struct holds, read only inside the `answeredSize` bytes its library answered; null for none. */
export function contextOf(pointer: object, answeredSize: number, definition: LaidOutType): object | null {
  const member = definition.described.members.find((candidate) => candidate.kind === DescribedKind.Context);
  return member === undefined || member.offset + pointerSize > answeredSize ? null : (koffi.decode(pointer, member.offset, "void *") as object | null);
}

/**
 * The operation at `offset`, or null when the provider does not offer it: the struct it answered ends before it, as
 * WEIVEL_STANDARD_OFFERS reads an operation past `size`, or holds NULL there.
 */
function functionAt(pointer: object, offset: number, answeredSize: number): object | null {
  return offset + pointerSize > answeredSize ? null : (koffi.decode(pointer, offset, "void *") as object | null);
}

/** A member named `release` would hide the `release()` an answer carrying a definition is given. */
const answerRelease = "release";

/**
 * What one description says, bound: its layouts, one call per operation and the bindings of the definitions it nests,
 * built once, and every definition struct described so bound through them, whichever library serves it.
 *
 * @implNote A definition an answer carries reuses the description's layouts and prototypes, and has its functions,
 * context and releases read afresh from its struct on every answer, since a provider may free a definition it lent
 * and lend another at the same address.
 */
class DescribedBinding {
  readonly layouts: DescribedLayouts;
  readonly blocking: readonly string[];
  readonly enums: DescribedEnums;
  readonly #description: Description;
  readonly #calls: readonly OperationCall[];
  readonly #nested: ReadonlyMap<string, DescribedBinding>;
  readonly #handedInShapes = new Map<string, HandedInShape>();

  /** @throws DescriptionLayoutError for a description whose layout this platform disagrees with, or that names what this binding cannot marshal. */
  constructor(description: Description) {
    this.#description = description;
    this.layouts = new DescribedLayouts(description);
    this.enums = enumsByName(description);
    this.#nested = new Map(description.definitions.map((nested) => [nested.definition, new DescribedBinding(nested)] as const));
    const blocking = new Set(description.blocking);
    const statusOperations = description.operations.filter((operation) => operation.returns === DescribedReturn.Status);
    this.#calls = statusOperations.map((operation) => {
      if (operation.name === "then") {
        throw this.#refuse("its operation then would make the bound object a thenable, which every await would call");
      }
      return new OperationCall(description.definition, operation, this.layouts, {
        blocking: blocking.has(operation.name),
        borrows: description.borrowing.includes(operation.name),
        index: description.operations.indexOf(operation),
        handedIn: (definition) => this.#handedInShape(definition),
      });
    });
    this.blocking = Object.freeze(this.#calls.filter((call) => call.blocking).map((call) => call.name));
    this.#calls.filter((call) => call.keepsAnswers).forEach((call) => this.#refuseHiddenRelease(call));
  }

  /** The shape of the definition `name` handed in, made once from the description nested for it. */
  #handedInShape(name: string | null): HandedInShape {
    let shape = name === null ? undefined : this.#handedInShapes.get(name);
    if (shape === undefined) {
      const nested = this.#nestedBinding(name);
      shape = new HandedInShape(nested.#description, nested.layouts);
      this.#handedInShapes.set(name!, shape);
    }
    return shape;
  }

  get operationNames(): readonly string[] {
    return this.#calls.map((call) => call.name);
  }

  #refuse(detail: string): DescriptionLayoutError {
    return new DescriptionLayoutError(this.#description.definition, detail);
  }

  #nestedBinding(name: string | null): DescribedBinding {
    const nested = name === null ? undefined : this.#nested.get(name);
    if (nested === undefined) {
      throw this.#refuse(`it names ${name} as a definition and nests no description of it`);
    }
    return nested;
  }

  /** The names an answer of `call` is read with at its top, where its own `release()` is given it. */
  #answerNames(call: OperationCall): readonly string[] {
    const [only, ...others] = call.answerParameters;
    if (only === undefined || others.length > 0) {
      return call.answerParameters.map((parameter) => parameter.name);
    }
    if (only.kind === DescribedKind.Definition) {
      return this.#nestedBinding(only.type).operationNames;
    }
    return only.kind === DescribedKind.Pointer ? this.layouts.type(only.type).visible.map((member) => member.name) : [];
  }

  #refuseHiddenRelease(call: OperationCall): void {
    if (this.#answerNames(call).includes(answerRelease)) {
      throw this.#refuse(`its operation ${call.name} answers a definition in an answer holding ${answerRelease}, which would hide the answer's own release`);
    }
  }

  /**
   * The `size` the definition's struct answered.
   *
   * @throws DescriptionLayoutError for a definition whose struct is smaller than the description's first shape.
   */
  #answeredSizeOf(pointer: object): number {
    const answered = koffi.decode(pointer, "uint32_t") as number;
    const firstShape = this.layouts.type(this.#description.definition).described.firstShape;
    if (answered < firstShape) {
      throw this.#refuse(`its library answered a struct of size ${answered}, below its first shape of ${firstShape}`);
    }
    return answered;
  }

  /** Every operation's target for the definition struct at `pointer`: its functions, its context and its releases. */
  #targetsOf(pointer: object, environment: BindingEnvironment, here: DescribedHere): ReadonlyMap<string, OperationTarget> {
    const answeredSize = this.#answeredSizeOf(pointer);
    const context = contextOf(pointer, answeredSize, this.layouts.type(this.#description.definition));
    const { holdings, isOpen, canRelease, calls } = environment;
    const releases = new Map(
      this.#description.operations
        .filter((operation) => operation.returns === DescribedReturn.Nothing)
        .map((operation) => [operation.name, new ReleaseCall(functionAt(pointer, operation.offset, answeredSize), context, calls)] as const),
    );
    const structs: StructContext = {
      layouts: this.layouts,
      holdings,
      freeHandle: (release, held) => {
        if (release !== null && canRelease()) {
          releases.get(release)?.free(held);
        }
      },
      bindCarried: (type, carried) => {
        const nested = here.description.definitions.find((candidate) => candidate.definition === type)!;
        return this.#nestedBinding(type).bindCarried(carried, environment, nested, here.carriedCalls !== undefined);
      },
      bindDescribedCarried: (carried, description) => {
        const { binding, read } = describedBindingOf(description, environment.check);
        return binding.bindCarried(carried, environment, read, true);
      },
    };
    const offsets = new Map(this.#description.operations.map((operation) => [operation.name, operation.offset] as const));
    const definition = koffi.address(pointer);
    const { libraryCalls } = environment;
    const beginPoolCall = (): PoolCall | undefined => {
      const prepared = here.carriedCalls === undefined ? libraryCalls?.get(here.description) : here.carriedCalls.get();
      if (libraryCalls === undefined || prepared === undefined) {
        return undefined;
      }
      const memory = libraryCalls.blockingCalls.begin();
      return { memory, invoke: (operation, parameters) => memory.invoke(prepared, definition, operation, parameters) };
    };
    const madeDefinitions = (name: string): ReusedDefinitions | undefined => {
      const nested = here.description.definitions.find((candidate) => candidate.definition === name)!;
      return libraryCalls?.definitions.of(nested);
    };
    return new Map(
      this.#calls.map((call) => [
        call.name,
        {
          symbol: `${this.#description.definition}.${call.name}`,
          functionPointer: functionAt(pointer, offsets.get(call.name)!, answeredSize),
          context,
          releases,
          structs,
          calls,
          isOpen,
          canRelease,
          beginPoolCall,
          madeDefinitions,
        },
      ] as const),
    );
  }

  /**
   * A bound object of one method per operation, each refused once `refusal` answers an error: async, or, when
   * `synchronous`, answering as the call does.
   */
  #boundObject(
    pointer: object,
    targets: ReadonlyMap<string, OperationTarget>,
    library: string | undefined,
    refusal: (symbol: string) => Error | undefined,
    synchronous = false,
  ): Record<string, unknown> {
    const bound = Object.create(null) as Record<string, unknown>;
    for (const call of this.#calls) {
      const target = targets.get(call.name)!;
      const invoke = (input: OperationInput = {}): unknown => {
        const refused = refusal(target.symbol);
        if (refused !== undefined) {
          throw refused;
        }
        return call.invoke(input, target);
      };
      Object.defineProperty(bound, call.name, { enumerable: true, value: synchronous ? invoke : async (input?: OperationInput) => invoke(input) });
    }
    blockingNames.set(bound, this.blocking);
    unofferedNames.set(bound, new Set([...targets].filter(([, target]) => target.functionPointer === null).map(([name]) => name)));
    rememberDescribedEnums(bound, this.enums);
    if (library !== undefined) {
      boundAddresses.set(bound, Object.freeze({ library, pointer }));
    }
    return bound;
  }

  /** The definition struct at `pointer`, described by `description` where it lies now, as its frozen bound object. */
  bind(pointer: object, description: Description, environment: BindingEnvironment, synchronous = false): BoundDefinition {
    const refusal = (symbol: string): Error | undefined => (environment.isOpen() ? undefined : new LibraryUnloadedError(symbol));
    const bound = this.#boundObject(pointer, this.#targetsOf(pointer, environment, { description }), environment.library, refusal, synchronous);
    boundRevisions.set(bound, description.revision);
    return Object.freeze(bound) as BoundDefinition;
  }

  /**
   * The definition struct at `pointer`, which an answer got through `parent` carried, as a bound object living, with
   * everything got through it, until `end`; the answer freezes it once it has been given its own `release()`.
   *
   * @param described its description where it lies now.
   * @param answered whether the answer holds that description too, rather than the library, so what is prepared for it
   * is freed with the answer.
   */
  bindCarried(pointer: object, parent: BindingEnvironment, described: Description, answered: boolean): CarriedDefinition {
    const scope = new CarriedScope(parent.calls, parent.holdings);
    const carriedCalls = !answered || parent.libraryCalls === undefined ? undefined : new CarriedCalls(described, parent.libraryCalls.blockingCalls);
    const here: DescribedHere = { description: described, ...(carriedCalls === undefined ? {} : { carriedCalls }) };
    const environment: BindingEnvironment = { ...parent, holdings: scope.holdings, calls: scope };
    const definition = this.#description.definition;
    const refusal = (symbol: string): Error | undefined => {
      if (!scope.live) {
        return new TypeError(`${definition} was carried by an answer that has been released, and lives only as long as that answer.`);
      }
      return parent.isOpen() ? undefined : new LibraryUnloadedError(symbol);
    };
    const bound = this.#boundObject(pointer, this.#targetsOf(pointer, environment, here), parent.library, refusal);
    boundRevisions.set(bound, described.revision);
    return {
      bound,
      end: (then) =>
        scope.close(() => {
          try {
            carriedCalls?.release();
          } finally {
            then();
          }
        }),
    };
  }
}

/**
 * Every binding made, by the content of its description.
 *
 * @implNote Keyed by what the description says rather than where it lies, since a provider may free a description and
 * make another at the same address; koffi frees no type it has made, so a binding per read would grow without bound
 * on a host that opens scopes again and again and on a program that starts hosts again and again, where one per
 * distinct description stays as small as they are few.
 */
const describedBindings = new Map<string, DescribedBinding>();

/** The binding of everything that says what `description` does, made at the first. @throws DescriptionLayoutError */
function bindingOf(description: Description): DescribedBinding {
  const key = contentOf(description);
  let binding = describedBindings.get(key);
  if (binding === undefined) {
    binding = new DescribedBinding(description);
    describedBindings.set(key, binding);
  }
  return binding;
}

/**
 * The description beside a definition, read, and the binding it shares with every one that says the same, once the standard's check passed
 * that description. The check
 * runs on every read; the binding is made once per distinct description.
 *
 * @throws Error for a NULL description, no check, or one the check refuses; OutOfMemoryError for a check answering
 * OUT_OF_MEMORY; DescriptionLayoutError for a description this platform or this binding cannot bind.
 */
function describedBindingOf(description: object | null, check: DescriptionCheck | undefined): { readonly binding: DescribedBinding; readonly read: Description } {
  const read = readDescription(checkedCarriedDescription(description, check));
  return { binding: bindingOf(read), read };
}

/** @throws as describedBindingOf does for a description it cannot pass. */
function checkedCarriedDescription(description: object | null, check: DescriptionCheck | undefined): object {
  if (description === null) {
    throw new Error("The definition was answered with no description beside it, so it cannot be bound.");
  }
  if (check === undefined) {
    throw new Error("The definition carries its description beside it, and the binding was given nothing to check it with.");
  }
  const checked = check(description);
  if (checked.status === Status.OutOfMemory) {
    throw new OutOfMemoryError("The check of a description carried beside its definition");
  }
  if (checked.status !== Status.Ok) {
    const where = checked.refusal === undefined ? "" : ` at ${checked.refusal.path === "" ? "its root" : checked.refusal.path}: ${checked.refusal.detail}`;
    throw new Error(`The description carried beside the definition was refused by the check, status ${checked.status}${where}.`);
  }
  return description;
}

/**
 * Builds a library definition's bound object from its description: the koffi layout of every struct it names, checked
 * against the description, and one prototype per operation, each built once per distinct description and reused by
 * every call.
 *
 * @throws DescriptionLayoutError, the caller's mistake, for a description whose layout this platform disagrees with
 * or that names what this binding cannot marshal.
 */
export function bindDescribed(bind: DefinitionToBind): BoundDefinition {
  const environment: BindingEnvironment = {
    library: bind.definition.library,
    holdings: bind.holdings,
    isOpen: bind.isOpen,
    canRelease: bind.canRelease ?? bind.isOpen,
    calls: bind.calls ?? noTracking,
    check: bind.check,
    ...(bind.libraryCalls === undefined ? {} : { libraryCalls: bind.libraryCalls }),
  };
  return bindingOf(bind.description).bind(bind.definition.pointer, bind.description, environment);
}

/**
 * Binds a definition a host got some other way than from a library's service, as the binding binds one a library
 * serves: one async method per operation, a blocking one run on koffi's worker thread, since no pool was given.
 *
 * No library stands behind the object, so nothing is released for its caller: every handle it answers, and every
 * answer carrying a definition, lives until the caller calls its `release()`.
 *
 * @param pointer the definition's struct, which must outlive the bound object.
 * @param description a `const weivel_standard_description *` that weivel_standard_description_check has passed; it is
 * read once here and never checked again.
 * @param check the standard's check, run over a description an answer carries beside a definition before that
 * definition is bound; without it, such a definition is refused when it is read.
 * @throws DescriptionLayoutError, the caller's mistake, for a description this platform or this binding cannot bind.
 */
export function bindDefinition(pointer: object, description: object, check?: DescriptionCheck): BoundDefinition {
  const read = readDescription(description);
  return bindingOf(read).bind(pointer, read, hostEnvironment(check));
}

/**
 * Binds a definition as bindDefinition does, each operation answering as its call does: one its description does not
 * mark blocking answers, or throws, before it returns, so a caller whose interface is synchronous presents it as such.
 */
export function bindDefinitionSynchronously(pointer: object, description: object, check?: DescriptionCheck): SynchronousBoundDefinition {
  const read = readDescription(description);
  return bindingOf(read).bind(pointer, read, hostEnvironment(check), true) as SynchronousBoundDefinition;
}

/** What a definition a host bound itself is bound in: no library, so nothing is released for its caller. */
function hostEnvironment(check: DescriptionCheck | undefined): BindingEnvironment {
  return { library: undefined, holdings: new HandleHoldings(), isOpen: () => true, canRelease: () => true, calls: noTracking, check };
}
