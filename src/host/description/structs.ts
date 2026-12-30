import koffi from "koffi";
import { copyBytesAt } from "../../core/memory.js";
import { EmbeddedNulError } from "../../core/text.js";
import { absentValue, isCounted, setMember } from "./absent.js";
import type { CallArena } from "./arena.js";
import type { DescribedHandle, HandleHoldings } from "./handles.js";
import type { HandedInDefinition } from "./handed-in.js";
import { DescribedKind } from "./layout.js";
import type { DescribedLayouts, LaidOutType, MemberPlan, ReachPlan } from "./layouts.js";
import { none, unreadableAnswer } from "./outcome.js";
import type { DescribedMember } from "./reader.js";
import { scalarForC, scalarFromC, scalarTypes } from "./scalars.js";
import { depthLimit, readValue, valueImage, valueKindOffset, writeValue } from "./values.js";

/** Frees a handle of the type it is named for, through the release the description names. */
export type HandleRelease = (release: string | null, pointer: object) => void;

/** A definition an answer carried, bound for the caller, which lives until its answer is released. */
export interface CarriedDefinition {
  readonly bound: object;
  /**
   * Refuses every new call at once, and calls `then` once every call running on it has returned and everything got
   * through it has been released.
   */
  end(then: () => void): void;
}

/** Binds the definition at `pointer`, of the struct `type` names, which one of the description's `definitions` describes. */
export type DefinitionBinder = (type: string, pointer: object) => CarriedDefinition;

/**
 * Binds the definition at `pointer` through `description`, the DESCRIPTION member beside it, once the standard's check
 * passed that description; `description` is null when the provider answered none.
 *
 * @throws Error for no description, or one the check refuses or this binding cannot bind.
 */
export type DescribedDefinitionBinder = (pointer: object, description: object | null) => CarriedDefinition;

/**
 * What one answer carries beyond its copy: every handle wrapped and every definition bound while it was read, and,
 * bound only when read, every definition described beside it.
 */
export class Carried {
  /** The operation that answered it, which a member that cannot be read later is told of. */
  readonly operation: string;
  readonly handles: DescribedHandle[] = [];
  /** The definitions the caller handed the call, which every handle it answered keeps callable until its release. */
  readonly handedIn: readonly HandedInDefinition[];
  readonly definitions: CarriedDefinition[] = [];
  /** How many definitions described beside them the answer holds, each bound into `definitions` once it is read. */
  describedDefinitions = 0;
  /** Set once the answer is released, after which no definition described in it is bound. */
  released = false;

  constructor(operation: string, handedIn: readonly HandedInDefinition[] = []) {
    this.operation = operation;
    this.handedIn = handedIn;
  }

  /** Whether the answer must be kept until its caller releases it, since a definition it carries lives that long. */
  get keepsAnswer(): boolean {
    return this.definitions.length > 0 || this.describedDefinitions > 0;
  }

  /** Releases every handle and ends every definition, as an answer that is never handed to its caller must. */
  releaseAll(): void {
    this.released = true;
    this.handles.forEach((handle) => handle.release());
    this.definitions.forEach((definition) => definition.end(() => {}));
  }
}

/** What one call reaches while it writes and reads structs: the layouts, the arena, and the library's handles. */
export interface StructContext {
  readonly layouts: DescribedLayouts;
  readonly holdings: HandleHoldings;
  readonly freeHandle: HandleRelease;
  readonly bindCarried: DefinitionBinder;
  readonly bindDescribedCarried: DescribedDefinitionBinder;
}

const pointerSize = koffi.sizeof("void *");
const sizeSize = koffi.sizeof("size_t");
export const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** What a reached kind is handed to koffi as, and how many it counts. */
export interface Written {
  readonly value: unknown;
  readonly count: number;
}

const nothingWritten: Written = { value: null, count: 0 };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
}

/** @throws TypeError naming the first key of `given` that is not one of `known`. */
export function refuseUnknownNames(given: Record<string, unknown>, known: readonly string[], where: string): void {
  const unknown = Object.keys(given).find((key) => !known.includes(key));
  if (unknown !== undefined) {
    throw new TypeError(`${where} has no ${unknown} a caller writes; it takes ${known.length === 0 ? "nothing" : known.join(", ")}.`);
  }
}

const visibleNames = new WeakMap<LaidOutType, readonly string[]>();

function visibleNamesOf(type: LaidOutType): readonly string[] {
  let names = visibleNames.get(type);
  if (names === undefined) {
    names = type.visible.map((member) => member.name);
    visibleNames.set(type, names);
  }
  return names;
}

/** Whether the pointer stored at `at` of `view` is NULL. */
function isNullAt(view: DataView, at: number): boolean {
  return pointerSize === 8 ? view.getBigUint64(at, littleEndian) === 0n : view.getUint32(at, littleEndian) === 0;
}

function sizeAt(view: DataView, at: number): number {
  return Number(sizeSize === 8 ? view.getBigUint64(at, littleEndian) : view.getUint32(at, littleEndian));
}

/** The scalar of `kind` stored at `at` of `view`, read without a call into koffi. */
export function scalarAt(view: DataView, at: number, kind: number): unknown {
  switch (kind) {
    case DescribedKind.U32:
      return view.getUint32(at, littleEndian);
    case DescribedKind.U64:
      return scalarFromC(kind, view.getBigUint64(at, littleEndian));
    case DescribedKind.I64:
      return scalarFromC(kind, view.getBigInt64(at, littleEndian));
    case DescribedKind.F64:
      return view.getFloat64(at, littleEndian);
    default:
      return scalarFromC(kind, sizeSize === 8 ? view.getBigUint64(at, littleEndian) : view.getUint32(at, littleEndian));
  }
}

/** A DataView over a copy of the `length` bytes of native memory at `pointer`. */
export function copiedViewOf(pointer: object, length: number): DataView {
  return new DataView(copyBytesAt(pointer, length).buffer);
}

/** Where an arena struct's image is encoded once it is whole. */
interface ArenaPlace {
  readonly block: object;
  readonly offset: number;
}

/** A struct whose image is still to be filled from what a caller handed, at its depth below the call's own. */
interface StructFill {
  readonly type: LaidOutType;
  readonly object: unknown;
  readonly where: string;
  readonly inCall: boolean;
  readonly depth: number;
  readonly image: Record<string, unknown>;
  readonly place: ArenaPlace | undefined;
}

/** A fill, or an arena struct's encoding, which runs once every fill its struct pushed has run. */
type WriteTask = StructFill | (() => void);

/** A struct an answer holds, still to be read into the object already standing for it. */
interface StructRead {
  readonly base: object;
  readonly view: DataView;
  readonly offset: number;
  readonly type: LaidOutType;
  readonly into: Record<string, unknown>;
  readonly depth: number;
  readonly carried: Carried;
}

/** Reverses `tasks` from `from` on, so the tasks one struct pushed run in its members' order. */
function reverseFrom(tasks: unknown[], from: number): void {
  for (let low = from, high = tasks.length - 1; low < high; low += 1, high -= 1) {
    const task = tasks[low];
    tasks[low] = tasks[high];
    tasks[high] = task;
  }
}

/**
 * Writes and reads the structs of one call, by the plans its definition was bound with. Structs nest no deeper than a
 * value tree may, so a cycle of pointers, in a caller's objects or a provider's answer, is refused rather than followed
 * for ever.
 *
 * @implNote A struct is written as one JavaScript image that koffi encodes in the call itself through the struct's
 * call type, texts, arrays and the structs they reach included, and read through a DataView over its memory, so a
 * scalar costs no call into koffi. What koffi cannot write from a value, a value tree and a struct reached through a
 * cycle of structs, is written into the call's arena and handed to koffi as an address. Both walks keep their own
 * stack of structs still to fill or read rather than recursing, so the depth limit is reached on any stack, however
 * little of it the caller left.
 */
export class StructWriter {
  readonly #writes: WriteTask[] = [];
  readonly #reads: StructRead[] = [];
  /** The bytes the call's readings copied, overwritten if one fails: they may be a secret, and nobody else could wipe it then. */
  readonly #copied: Uint8Array[] = [];

  constructor(
    readonly context: StructContext,
    readonly arena: CallArena,
  ) {}

  /**
   * `object` as a `type`, its leading size set, a member it leaves out at its zero: koffi writes it through the type's
   * call type when `inCall`, and through its arena type otherwise.
   *
   * @throws TypeError for anything but a plain object, a member the type does not let a caller write, a value its
   * member's kind does not hold, or structs nested deeper than the standard's limit.
   */
  image(type: LaidOutType, object: unknown, where: string, inCall: boolean): Record<string, unknown> {
    return this.#writing(() => this.#structImage(type, object, where, inCall, 0, undefined));
  }

  /**
   * What a pointer-sized member or parameter `plan` reaches is handed to koffi as, and how many it counts: the
   * JavaScript value koffi writes when `inCall` and the plan lets it, an address in the arena otherwise. A left-out
   * value is NULL with a count of 0.
   */
  written(plan: ReachPlan, value: unknown, where: string, inCall: boolean): Written {
    return this.#writing(() => this.#written(plan, value, where, inCall, 0));
  }

  #writing<Result>(start: () => Result): Result {
    try {
      const result = start();
      reverseFrom(this.#writes, 0);
      for (let task = this.#writes.pop(); task !== undefined; task = this.#writes.pop()) {
        if (typeof task === "function") {
          task();
        } else {
          this.#fill(task);
        }
      }
      return result;
    } finally {
      this.#writes.length = 0;
    }
  }

  /** The image standing for `object`, filled once the walk reaches it, and encoded at `place` once it is whole. */
  #structImage(type: LaidOutType, object: unknown, where: string, inCall: boolean, depth: number, place: ArenaPlace | undefined): Record<string, unknown> {
    const image: Record<string, unknown> = {};
    if (type.leadingSize) {
      image.size = type.described.size;
    }
    if (object !== undefined && depth > depthLimit) {
      throw new TypeError(`${where} nests structs deeper than ${depthLimit} levels, which no call hands on.`);
    }
    if (object !== undefined || place !== undefined) {
      this.#writes.push({ type, object, where, inCall, depth, image, place });
    }
    return image;
  }

  #fill(fill: StructFill): void {
    const { type, object, where, inCall, depth, image, place } = fill;
    if (place !== undefined) {
      this.#writes.push(() => koffi.encode(place.block, place.offset, type.arenaType, image));
    }
    if (object === undefined) {
      return;
    }
    if (!isPlainObject(object)) {
      throw new TypeError(`${where} is a ${type.described.name}, written as a plain object.`);
    }
    refuseUnknownNames(object, visibleNamesOf(type), where);
    const pushedFrom = this.#writes.length;
    for (const plan of type.plans) {
      this.#memberImage(image, plan, object[plan.member.name], `${where}.${plan.member.name}`, inCall, depth);
    }
    reverseFrom(this.#writes, pushedFrom);
  }

  #memberImage(image: Record<string, unknown>, plan: MemberPlan, value: unknown, where: string, inCall: boolean, depth: number): void {
    const { member } = plan;
    const scalar = scalarTypes[member.kind];
    if (scalar !== undefined) {
      image[member.name] = scalarForC(member.kind, value, where);
      return;
    }
    if (member.kind === DescribedKind.Struct) {
      image[member.name] = this.#structImage(plan.target!, value, where, inCall, depth + 1, undefined);
      return;
    }
    if (member.kind === DescribedKind.Value) {
      const node = valueImage(this.arena, value);
      if (node !== undefined) {
        image[member.name] = node;
      }
      return;
    }
    const written = this.#written(plan, value, where, inCall, depth + 1);
    image[member.name] = written.value;
    if (plan.count !== null) {
      image[plan.count.name] = written.count;
    }
  }

  #written(plan: ReachPlan, value: unknown, where: string, inCall: boolean, depth: number): Written {
    const byKoffi = inCall && plan.marshalledByKoffi;
    switch (plan.reached.kind) {
      case DescribedKind.Text:
        return { value: byKoffi ? checkedText(value, where) : this.#arenaText(value, where), count: 0 };
      case DescribedKind.Texts:
        return this.#texts(value, where, byKoffi);
      case DescribedKind.Bytes:
        return this.#bytes(value, where, byKoffi);
      case DescribedKind.Pointer:
        return { value: this.#pointed(plan, value, where, byKoffi, depth), count: 0 };
      case DescribedKind.Array:
        return this.#array(plan, value, where, byKoffi, depth);
      case DescribedKind.Handle:
        return {
          value: value === undefined || value === null ? null : this.context.holdings.pointerOf(value, plan.reached.type!, where, this.arena),
          count: 0,
        };
      default:
        if (value !== undefined) {
          throw new TypeError(`${where} is the provider's own, and a caller writes nothing there.`);
        }
        return nothingWritten;
    }
  }

  #arenaText(value: unknown, where: string): object | null {
    const text = checkedText(value, where);
    return text === null ? null : this.arena.text(text);
  }

  #texts(value: unknown, where: string, byKoffi: boolean): Written {
    const texts = arrayOf(value, where);
    if (texts.length === 0) {
      return nothingWritten;
    }
    if (byKoffi) {
      return { value: texts.map((text, index) => checkedText(text, `${where}[${index}]`)), count: texts.length };
    }
    const block = this.arena.allocate(texts.length * pointerSize);
    koffi.encode(block, 0, "void *", texts.map((text, index) => this.#arenaText(text, `${where}[${index}]`)), texts.length);
    return { value: block, count: texts.length };
  }

  #bytes(value: unknown, where: string, byKoffi: boolean): Written {
    if (value === undefined) {
      return nothingWritten;
    }
    if (!(value instanceof Uint8Array)) {
      throw new TypeError(`${where} is bytes, written as a Uint8Array.`);
    }
    if (value.length === 0) {
      return nothingWritten;
    }
    return { value: byKoffi ? value : this.arena.bytes(value), count: value.length };
  }

  #pointed(plan: ReachPlan, value: unknown, where: string, byKoffi: boolean, depth: number): unknown {
    if (value === undefined) {
      return null;
    }
    if (plan.reached.element === DescribedKind.Value) {
      const block = this.arena.allocate(plan.stride);
      if (value !== none) {
        writeValue(this.arena, block, 0, value);
      }
      return block;
    }
    if (byKoffi) {
      return this.#structImage(plan.target!, value, where, true, depth, undefined);
    }
    const block = this.arena.allocate(plan.target!.described.size);
    this.#structImage(plan.target!, value, where, false, depth, { block, offset: 0 });
    return block;
  }

  #array(plan: ReachPlan, value: unknown, where: string, byKoffi: boolean, depth: number): Written {
    const items = arrayOf(value, where);
    if (items.length === 0) {
      return nothingWritten;
    }
    const { element } = plan.reached;
    if (element === DescribedKind.Value) {
      const block = this.arena.allocate(items.length * plan.stride);
      items.forEach((item, index) => {
        if (item === undefined) {
          throw new TypeError(`${where}[${index}] is a value in an array, where NONE may not stand.`);
        }
        writeValue(this.arena, block, index * plan.stride, item);
      });
      return { value: block, count: items.length };
    }
    if (element === DescribedKind.Struct) {
      if (byKoffi) {
        return { value: items.map((item, index) => this.#structImage(plan.target!, item, `${where}[${index}]`, true, depth, undefined)), count: items.length };
      }
      const block = this.arena.allocate(items.length * plan.stride);
      items.forEach((item, index) => this.#structImage(plan.target!, item, `${where}[${index}]`, false, depth, { block, offset: index * plan.stride }));
      return { value: block, count: items.length };
    }
    const scalars = items.map((item, index) => scalarForC(element, item, `${where}[${index}]`));
    return { value: byKoffi ? scalars : this.#arenaScalars(plan, scalars), count: items.length };
  }

  #arenaScalars(plan: ReachPlan, scalars: readonly unknown[]): object {
    const type = scalarTypes[plan.reached.element]!;
    const block = this.arena.allocate(scalars.length * plan.stride);
    koffi.encode(block, 0, type, scalars, scalars.length);
    return block;
  }

  /**
   * Reads a `type` at `offset` of `base`, whose bytes `view` covers from `base` on, as a plain object, leaving out a
   * NULL pointer, a NULL handle and a value of kind NONE; a handle it holds is wrapped and a definition it holds is
   * bound, one described beside it only once it is read, `carried` collecting every one.
   *
   * @throws Error for structs nested deeper than the standard's limit, as a cycle of pointers is, and for texts, bytes
   * or an array answered as NULL beside a count above 0.
   */
  readStruct(base: object, view: DataView, offset: number, type: LaidOutType, carried: Carried): Record<string, unknown> {
    return this.#reading(() => this.#startStruct(base, view, offset, type, 0, carried));
  }

  /**
   * Reads what the pointer stored at `at` of `holder` reaches, a NULL one as `absentValue` states.
   */
  readReached(plan: ReachPlan, holder: object, at: number, isNull: boolean, count: number, carried: Carried): unknown {
    return this.#reading(() => this.#readReached(plan, holder, at, isNull, count, 0, carried));
  }

  #reading<Result>(start: () => Result): Result {
    try {
      const result = start();
      reverseFrom(this.#reads, 0);
      for (let read = this.#reads.pop(); read !== undefined; read = this.#reads.pop()) {
        this.#readMembers(read);
      }
      return result;
    } catch (error) {
      this.#copied.forEach((bytes) => bytes.fill(0));
      throw error;
    } finally {
      this.#reads.length = 0;
    }
  }

  /** The object standing for the struct at `offset` of `base`, its members read once the walk reaches it. */
  #startStruct(base: object, view: DataView, offset: number, type: LaidOutType, depth: number, carried: Carried): Record<string, unknown> {
    if (depth > depthLimit) {
      throw new Error(`The provider answered structs nested deeper than ${depthLimit} levels.`);
    }
    const into: Record<string, unknown> = {};
    this.#reads.push({ base, view, offset, type, into, depth, carried });
    return into;
  }

  #readMembers(read: StructRead): void {
    const pushedFrom = this.#reads.length;
    for (const plan of read.type.plans) {
      if (plan.describedBy !== null) {
        this.#deferDescribedDefinition(read, plan, plan.describedBy);
        continue;
      }
      setMember(read.into, plan.member.name, this.#readMember(read, plan));
    }
    reverseFrom(this.#reads, pushedFrom);
  }

  /**
   * Gives `into` the member as a getter binding the definition through the description beside it when it is first
   * read, never while the answer is, so a definition reaching itself through such members never recurses here; a NULL
   * definition is left out, its description unread. The getter is not enumerable, so a spread, a copy or a JSON of the
   * answer reads no such member and neither binds nor refuses it.
   */
  #deferDescribedDefinition(read: StructRead, plan: MemberPlan, describedBy: DescribedMember): void {
    const { base, view, offset, into, carried } = read;
    const at = offset + plan.member.offset;
    if (isNullAt(view, at)) {
      return;
    }
    const pointer = pointerAt(base, at);
    const descriptionAt = offset + describedBy.offset;
    const description = isNullAt(view, descriptionAt) ? null : pointerAt(base, descriptionAt);
    const name = plan.member.name;
    carried.describedDefinitions += 1;
    let bound: object | undefined;
    Object.defineProperty(into, name, {
      enumerable: false,
      get: () => {
        if (bound === undefined) {
          if (carried.released) {
            throw new TypeError(`${name} was carried by an answer that has been released, and is bound only while that answer lives.`);
          }
          const definition = this.#bindDescribed(pointer, description, carried);
          carried.definitions.push(definition);
          bound = Object.freeze(definition.bound);
        }
        return bound;
      },
    });
  }

  /** @throws DescribedCallError of OUTCOME_UNKNOWN for one that cannot be bound, since the call that answered it ran. */
  #bindDescribed(pointer: object, description: object | null, carried: Carried): CarriedDefinition {
    try {
      return this.context.bindDescribedCarried(pointer, description);
    } catch (error) {
      throw unreadableAnswer(carried.operation, error);
    }
  }

  #readMember(read: StructRead, plan: MemberPlan): unknown {
    const { base, view, offset, depth, carried } = read;
    const { member } = plan;
    const at = offset + member.offset;
    if (member.kind in scalarTypes) {
      return scalarAt(view, at, member.kind);
    }
    switch (member.kind) {
      case DescribedKind.Struct:
        return this.#startStruct(base, view, at, plan.target!, depth + 1, carried);
      case DescribedKind.Value:
        return view.getUint32(at + valueKindOffset, littleEndian) === 0 ? undefined : readValue(base, at);
      default: {
        const count = plan.count === null ? 0 : sizeAt(view, offset + plan.count.offset);
        const isNull = isNullAt(view, at);
        if (isNull && count > 0) {
          throw new Error(`The provider answered ${member.name} as NULL beside a count of ${count}.`);
        }
        return this.#readReached(plan, base, at, isNull, count, depth + 1, carried);
      }
    }
  }

  #readReached(plan: ReachPlan, holder: object, at: number, isNull: boolean, count: number, depth: number, carried: Carried): unknown {
    const { kind, release, type } = plan.reached;
    if (isNull || (count === 0 && isCounted(kind))) {
      return absentValue(kind);
    }
    switch (kind) {
      case DescribedKind.Text:
        return koffi.decode(holder, at, "const char *") as string;
      case DescribedKind.Texts:
        return readTexts(pointerAt(holder, at), count);
      case DescribedKind.Bytes:
        return this.#copyOf(pointerAt(holder, at), count);
      case DescribedKind.Pointer:
        return this.#readElements(plan, pointerAt(holder, at), 1, depth, carried)[0];
      case DescribedKind.Array:
        return this.#readElements(plan, pointerAt(holder, at), count, depth, carried);
      case DescribedKind.Handle:
        return this.#hold(pointerAt(holder, at), type!, release, carried);
      case DescribedKind.Definition:
        return this.#bindCarried(pointerAt(holder, at), type!, carried);
      default:
        return undefined;
    }
  }

  #copyOf(pointer: object, count: number): Uint8Array {
    const bytes = copyBytesAt(pointer, count);
    this.#copied.push(bytes);
    return bytes;
  }

  #readElements(plan: ReachPlan, pointer: object, count: number, depth: number, carried: Carried): unknown[] {
    const { element } = plan.reached;
    if (element === DescribedKind.Struct) {
      const view = copiedViewOf(pointer, count * plan.stride);
      return Array.from({ length: count }, (_, index) => this.#startStruct(pointer, view, index * plan.stride, plan.target!, depth, carried));
    }
    if (element === DescribedKind.Value) {
      return Array.from({ length: count }, (_, index) => readValue(pointer, index * plan.stride));
    }
    return Array.from(koffi.decode(pointer, 0, scalarTypes[element]!, count) as ArrayLike<number | bigint>, (raw) => scalarFromC(element, raw));
  }

  #hold(pointer: object, type: string, release: string | null, carried: Carried): DescribedHandle {
    const lettingGo = carried.handedIn.map((definition) => definition.hold());
    const handle = this.context.holdings.hold(pointer, type, (held) => {
      try {
        this.context.freeHandle(release, held);
      } finally {
        lettingGo.forEach((letGo) => letGo());
      }
    });
    carried.handles.push(handle);
    return handle;
  }

  #bindCarried(pointer: object, type: string, carried: Carried): object {
    const definition = this.context.bindCarried(type, pointer);
    carried.definitions.push(definition);
    return definition.bound;
  }
}

function pointerAt(holder: object, at: number): object {
  return koffi.decode(holder, at, "void *") as object;
}

function readTexts(pointer: object, count: number): (string | null)[] {
  return Array.from({ length: count }, (_, index) => koffi.decode(pointer, index * pointerSize, "const char *") as string | null);
}

function arrayOf(value: unknown, where: string): readonly unknown[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TypeError(`${where} is counted, written as an array.`);
  }
  return value;
}

/** @throws TypeError for anything but a string, null or undefined, and EmbeddedNulError for a string holding a NUL. */
function checkedText(value: unknown, where: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new TypeError(`${where} is a text, written as a string or null.`);
  }
  if (value.includes("\u0000")) {
    throw new EmbeddedNulError(value);
  }
  return value;
}
