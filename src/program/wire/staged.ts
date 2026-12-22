import { absentValue, setMember } from "../../host/description/absent.js";
import { DescribedKind, DescribedRole } from "../../host/description/layout.js";
import { none } from "../../host/description/outcome.js";
import type { DescribedParameter, DescribedType, Description } from "../../host/description/reader.js";
import { setEntry, type NativeValue } from "../../host/description/values.js";

/** WEIVEL_STANDARD_WIRE_STAGED_NULL: a TEXT, BYTES or TEXTS length standing for NULL. */
const stagedNull = 0xffffffff;
/** WEIVEL_STANDARD_VALUE_DEPTH_LIMIT. */
const depthLimit = 1000;

const ValueKind = { None: 0, Null: 1, Boolean: 2, Number: 3, Text: 4, List: 5, Record: 6 } as const;

/** Which part of a call a staged value carries (`weivel/wire_staged.h`). */
export type StagedPart = "inputs" | "answers" | "refusal";

/**
 * What a staged part names by reference: a handle, a definition or a description crosses as a `u64` the engine made,
 * so the binding turns its own objects into references when it writes, and references into objects when it reads.
 */
export interface StagedReferences {
  referenceOf(kind: "handle" | "definition" | "description", value: unknown, type: string | null): bigint;
  objectOf(kind: "handle" | "definition" | "description", reference: bigint, type: string | null, definition?: StagedDefinition): unknown;
}

/** A definition crossing in the staged form: its reference, and the operations its sender offers. */
export interface StagedDefinition {
  readonly reference: bigint;
  readonly offered: Uint8Array;
  readonly operationCount: number;
}

/** A staged part that is not the part, its path naming where. */
export class StagedFormError extends Error {
  constructor(readonly path: string, detail: string) {
    super(`${path === "" ? "the part" : path}: ${detail}`);
    this.name = "StagedFormError";
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** A growable little-endian byte writer. */
export class StagedWriter {
  #bytes: Uint8Array;
  #view: DataView;
  length = 0;

  constructor(capacity = 256) {
    this.#bytes = new Uint8Array(capacity);
    this.#view = new DataView(this.#bytes.buffer);
  }

  get bytes(): Uint8Array {
    return this.#bytes.subarray(0, this.length);
  }

  /** The memory written into, which a write past its end replaces with a larger one. */
  get buffer(): ArrayBuffer {
    return this.#bytes.buffer as ArrayBuffer;
  }

  reset(): void {
    this.length = 0;
  }

  #room(count: number): number {
    const at = this.length;
    if (at + count > this.#bytes.length) {
      const grown = new Uint8Array(Math.max(this.#bytes.length * 2, at + count));
      grown.set(this.#bytes.subarray(0, at));
      this.#bytes = grown;
      this.#view = new DataView(grown.buffer);
    }
    this.length = at + count;
    return at;
  }

  u8(value: number): void {
    const at = this.#room(1);
    this.#view.setUint8(at, value);
  }

  u32(value: number): void {
    const at = this.#room(4);
    this.#view.setUint32(at, value, true);
  }

  u64(value: bigint): void {
    const at = this.#room(8);
    this.#view.setBigUint64(at, BigInt.asUintN(64, value), true);
  }

  f64(value: number): void {
    const at = this.#room(8);
    this.#view.setFloat64(at, value, true);
  }

  raw(bytes: Uint8Array): void {
    const at = this.#room(bytes.length);
    this.#bytes.set(bytes, at);
  }
}

/** A little-endian reader over one staged part, refusing to read past its end. */
export class StagedReader {
  readonly #view: DataView;
  readonly #bytes: Uint8Array;
  at: number;
  readonly end: number;

  constructor(bytes: Uint8Array, at = 0, end = bytes.length) {
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.at = at;
    this.end = end;
  }

  #take(count: number, path: string): number {
    if (this.at + count > this.end) {
      throw new StagedFormError(path, "the part ends before its value does");
    }
    const at = this.at;
    this.at += count;
    return at;
  }

  u8(path: string): number {
    return this.#view.getUint8(this.#take(1, path));
  }

  u32(path: string): number {
    return this.#view.getUint32(this.#take(4, path), true);
  }

  u64(path: string): bigint {
    return this.#view.getBigUint64(this.#take(8, path), true);
  }

  f64(path: string): number {
    return this.#view.getFloat64(this.#take(8, path), true);
  }

  raw(count: number, path: string): Uint8Array {
    const at = this.#take(count, path);
    return this.#bytes.slice(at, at + count);
  }
}

/** A member or parameter as the staged form reads it. */
interface Slot {
  readonly name: string;
  readonly kind: number;
  readonly element: number;
  readonly type: string | null;
}

function joined(path: string, name: string | number): string {
  return typeof name === "number" ? `${path}[${name}]` : path === "" ? name : `${path}.${name}`;
}

function countedNames(slots: readonly { count: string | null }[]): Set<string> {
  return new Set(slots.flatMap((slot) => (slot.count === null ? [] : [slot.count])));
}

/** The members of `type` the staged form carries: never its leading `size`, a STORAGE, or a SIZE another counts by. */
function crossingMembers(type: DescribedType): DescribedType["members"] {
  const counted = countedNames(type.members);
  return type.members.filter(
    (member, at) =>
      !(at === 0 && member.name === "size" && member.kind === DescribedKind.U32 && member.offset === 0) &&
      member.kind !== DescribedKind.Storage &&
      member.kind !== DescribedKind.Context &&
      !(member.kind === DescribedKind.Size && counted.has(member.name)),
  );
}

/** The parameters of a part, in the description's order: never the context, nor a SIZE another counts by. */
export function partParameters(description: Description, operation: number, part: StagedPart): readonly DescribedParameter[] {
  const parameters = description.operations[operation]?.parameters ?? [];
  const role = part === "inputs" ? DescribedRole.Input : part === "answers" ? DescribedRole.Answer : DescribedRole.Refusal;
  const counted = countedNames(parameters);
  return parameters.filter(
    (parameter) =>
      parameter.role === role &&
      parameter.kind !== DescribedKind.Context &&
      !(parameter.kind === DescribedKind.Size && counted.has(parameter.name)),
  );
}

function typeNamed(description: Description, name: string | null, path: string): DescribedType {
  const type = description.types.find((candidate) => candidate.name === name);
  if (type === undefined) {
    throw new StagedFormError(path, `the description names no struct ${name}`);
  }
  return type;
}

function nestedDescription(description: Description, type: string | null): Description | undefined {
  return description.definitions.find((nested) => nested.definition === type);
}

/** An integer of 64 bits as a JavaScript value: a number within 2^53, a bigint beyond, as a bound call answers it. */
function wideNumber(value: bigint, signed: boolean): number | bigint {
  const read = signed ? BigInt.asIntN(64, value) : value;
  return read <= BigInt(Number.MAX_SAFE_INTEGER) && read >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(read) : read;
}

function wideFrom(value: unknown, signed: boolean, path: string): bigint {
  let wide: bigint;
  if (typeof value === "bigint") {
    wide = value;
  } else if (typeof value === "number" && Number.isSafeInteger(value)) {
    wide = BigInt(value);
  } else if (value === undefined) {
    return 0n;
  } else {
    throw new StagedFormError(path, "a 64-bit integer must be a safe integer or a bigint");
  }
  const [lowest, highest] = signed ? [-(2n ** 63n), 2n ** 63n - 1n] : [0n, 2n ** 64n - 1n];
  if (wide < lowest || wide > highest) {
    throw new StagedFormError(path, `${wide} lies outside the ${signed ? "signed" : "unsigned"} 64-bit range`);
  }
  return wide;
}

function u32From(value: unknown, path: string): number {
  const number = numberFrom(value, path);
  if (!Number.isInteger(number) || number < 0 || number > 0xffffffff) {
    throw new StagedFormError(path, `${number} is no whole number from 0 to 4294967295`);
  }
  return number;
}

function numberFrom(value: unknown, path: string): number {
  if (value === undefined) {
    return 0;
  }
  if (typeof value !== "number") {
    throw new StagedFormError(path, "a number was expected");
  }
  return value;
}

/** Writes JavaScript values in the staged form of one description. */
class PartWriter {
  constructor(
    readonly description: Description,
    readonly out: StagedWriter,
    readonly references: StagedReferences | undefined,
  ) {}

  #reference(kind: "handle" | "definition" | "description", value: unknown, type: string | null, path: string): bigint {
    if (value === null || value === undefined) {
      return 0n;
    }
    if (this.references === undefined) {
      throw new StagedFormError(path, `a ${kind} crosses and nothing names references`);
    }
    return this.references.referenceOf(kind, value, type);
  }

  #text(value: unknown, path: string): void {
    if (value === null || value === undefined) {
      this.out.u32(stagedNull);
      return;
    }
    if (typeof value !== "string") {
      throw new StagedFormError(path, "a text was expected");
    }
    if (value.includes("\0")) {
      throw new StagedFormError(path, "a text holds a NUL");
    }
    const bytes = textEncoder.encode(value);
    this.out.u32(bytes.length);
    this.out.raw(bytes);
  }

  #scalar(kind: number, value: unknown, path: string): void {
    switch (kind) {
      case DescribedKind.U32:
        this.out.u32(u32From(value, path));
        return;
      case DescribedKind.U64:
      case DescribedKind.Size:
        this.out.u64(wideFrom(value, false, path));
        return;
      case DescribedKind.I64:
        this.out.u64(wideFrom(value, true, path));
        return;
      case DescribedKind.F64:
        this.out.f64(numberFrom(value, path));
        return;
      default:
        throw new StagedFormError(path, `kind ${kind} is no scalar`);
    }
  }

  value(value: unknown, path: string, depth: number): void {
    if (depth > depthLimit) {
      throw new StagedFormError(path, "a value tree nests too deep");
    }
    if (value === undefined) {
      this.out.u8(ValueKind.None);
    } else if (value === null) {
      this.out.u8(ValueKind.Null);
    } else if (typeof value === "boolean") {
      this.out.u8(ValueKind.Boolean);
      this.out.u8(value ? 1 : 0);
    } else if (typeof value === "number") {
      this.out.u8(ValueKind.Number);
      this.out.f64(value);
    } else if (typeof value === "string") {
      this.out.u8(ValueKind.Text);
      this.#text(value, path);
    } else if (Array.isArray(value)) {
      this.out.u8(ValueKind.List);
      this.out.u32(value.length);
      value.forEach((item, at) => this.value(item, joined(path, at), depth + 1));
    } else if (typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>);
      this.out.u8(ValueKind.Record);
      this.out.u32(entries.length);
      for (const [key, item] of entries) {
        this.#text(key, path);
        this.value(item, joined(path, key), depth + 1);
      }
    } else {
      throw new StagedFormError(path, "a value tree holds what no node holds");
    }
  }

  #definition(slot: Slot, value: unknown, path: string): void {
    const reference = this.#reference("definition", value, slot.type, path);
    this.out.u64(reference);
    if (reference === 0n) {
      return;
    }
    const crossing = value as Partial<StagedDefinition>;
    const count = crossing.operationCount ?? nestedDescription(this.description, slot.type)?.operations.length ?? 0;
    const offered = crossing.offered;
    this.out.u32(count);
    const mask = new Uint8Array(Math.ceil(count / 8));
    if (offered !== undefined) {
      mask.set(offered.subarray(0, mask.length));
    } else {
      mask.fill(0xff);
      if (count % 8 !== 0) {
        mask[mask.length - 1] = (1 << count % 8) - 1;
      }
    }
    this.out.raw(mask);
  }

  struct(type: DescribedType, value: unknown, path: string, depth: number): void {
    if (depth > depthLimit) {
      throw new StagedFormError(path, "structs nest too deep");
    }
    const fields = (value ?? {}) as Record<string, unknown>;
    for (const member of crossingMembers(type)) {
      this.slot(member, fields[member.name], joined(path, member.name), depth);
    }
  }

  #element(slot: Slot, value: unknown, path: string, depth: number): void {
    if (slot.element === DescribedKind.Struct) {
      this.struct(typeNamed(this.description, slot.type, path), value, path, depth + 1);
    } else if (slot.element === DescribedKind.Value) {
      this.value(value === none ? undefined : value, path, depth + 1);
    } else {
      this.#scalar(slot.element, value, path);
    }
  }

  slot(slot: Slot, value: unknown, path: string, depth: number): void {
    switch (slot.kind) {
      case DescribedKind.Text:
        this.#text(value, path);
        return;
      case DescribedKind.Texts:
        if (value === null || value === undefined) {
          this.out.u32(stagedNull);
          return;
        }
        this.out.u32((value as unknown[]).length);
        (value as unknown[]).forEach((text, at) => this.#text(text, joined(path, at)));
        return;
      case DescribedKind.Bytes:
        if (value === null || value === undefined) {
          this.out.u32(stagedNull);
          return;
        }
        if (!(value instanceof Uint8Array)) {
          throw new StagedFormError(path, "bytes must be a Uint8Array");
        }
        this.out.u32(value.length);
        this.out.raw(value);
        return;
      case DescribedKind.Struct:
        this.struct(typeNamed(this.description, slot.type, path), value, path, depth + 1);
        return;
      case DescribedKind.Pointer:
        if (value === undefined || (value === null && slot.element !== DescribedKind.Value)) {
          this.out.u8(0);
          return;
        }
        this.out.u8(1);
        this.#element(slot, value, path, depth);
        return;
      case DescribedKind.Array: {
        const items = (value ?? []) as unknown[];
        this.out.u32(items.length);
        items.forEach((item, at) => this.#element(slot, item, joined(path, at), depth));
        return;
      }
      case DescribedKind.Value:
        this.value(value, path, depth + 1);
        return;
      case DescribedKind.Handle:
        this.out.u64(this.#reference("handle", value, slot.type, path));
        return;
      case DescribedKind.Definition:
      case DescribedKind.DescribedDefinition:
        this.#definition(slot, value, path);
        return;
      case DescribedKind.Description:
        this.out.u64(this.#reference("description", value, null, path));
        return;
      default:
        this.#scalar(slot.kind, value, path);
    }
  }

  /** An answer parameter, staged as its value: a struct answer as the struct, a tree as its root. */
  answer(parameter: DescribedParameter, value: unknown, path: string): void {
    if (parameter.kind === DescribedKind.Pointer && parameter.element === DescribedKind.Struct) {
      this.struct(typeNamed(this.description, parameter.type, path), value, path, 1);
    } else {
      this.slot(parameter, value, path, 0);
    }
  }
}

const kindsOfReferences = { handle: DescribedKind.Handle, definition: DescribedKind.Definition, description: DescribedKind.Description } as const;

/** Reads the staged form of one description into JavaScript values. */
class PartReader {
  constructor(
    readonly description: Description,
    readonly from: StagedReader,
    readonly references: StagedReferences | undefined,
    readonly absent: (kind: number) => unknown,
  ) {}

  #object(kind: "handle" | "definition" | "description", reference: bigint, type: string | null, path: string, definition?: StagedDefinition): unknown {
    if (reference === 0n) {
      return this.absent(kindsOfReferences[kind]);
    }
    if (this.references === undefined) {
      throw new StagedFormError(path, `a ${kind} crosses and nothing names references`);
    }
    return this.references.objectOf(kind, reference, type, definition);
  }

  #text(path: string): string | null {
    const length = this.from.u32(path);
    if (length === stagedNull) {
      return null;
    }
    let text: string;
    try {
      text = textDecoder.decode(this.from.raw(length, path));
    } catch {
      throw new StagedFormError(path, "a text is not well-formed UTF-8");
    }
    if (text.includes("\0")) {
      throw new StagedFormError(path, "a text holds a NUL");
    }
    return text;
  }

  #scalar(kind: number, path: string): number | bigint {
    switch (kind) {
      case DescribedKind.U32:
        return this.from.u32(path);
      case DescribedKind.U64:
      case DescribedKind.Size:
        return wideNumber(this.from.u64(path), false);
      case DescribedKind.I64:
        return wideNumber(this.from.u64(path), true);
      case DescribedKind.F64:
        return this.from.f64(path);
      default:
        throw new StagedFormError(path, `kind ${kind} is no scalar`);
    }
  }

  /** A node below a tree's root, where NONE may not stand. */
  #below(path: string, depth: number): NativeValue {
    const node = this.value(path, depth + 1);
    if (node === undefined) {
      throw new StagedFormError(path, "a value tree holds NONE below its root");
    }
    return node;
  }

  value(path: string, depth: number): NativeValue | undefined {
    if (depth > depthLimit) {
      throw new StagedFormError(path, "a value tree nests too deep");
    }
    const kind = this.from.u8(path);
    switch (kind) {
      case ValueKind.None:
        return undefined;
      case ValueKind.Null:
        return null;
      case ValueKind.Boolean: {
        const flag = this.from.u8(path);
        if (flag > 1) {
          throw new StagedFormError(path, "a boolean is neither 0 nor 1");
        }
        return flag === 1;
      }
      case ValueKind.Number: {
        const number = this.from.f64(path);
        if (!Number.isFinite(number)) {
          throw new StagedFormError(path, "a number is not finite");
        }
        return number;
      }
      case ValueKind.Text: {
        const text = this.#text(path);
        if (text === null) {
          throw new StagedFormError(path, "a text node is NULL");
        }
        return text;
      }
      case ValueKind.List:
        return Array.from({ length: this.from.u32(path) }, (_, at) => this.#below(joined(path, at), depth));
      case ValueKind.Record: {
        const record: Record<string, NativeValue> = {};
        const count = this.from.u32(path);
        for (let at = 0; at < count; at++) {
          const key = this.#text(path);
          if (key === null || Object.hasOwn(record, key)) {
            throw new StagedFormError(path, "a record's key is NULL or given twice");
          }
          setEntry(record, key, this.#below(joined(path, key), depth));
        }
        return record;
      }
      default:
        throw new StagedFormError(path, `no value kind ${kind}`);
    }
  }

  #definition(slot: Slot, path: string): unknown {
    const reference = this.from.u64(path);
    if (reference === 0n) {
      return this.absent(slot.kind);
    }
    const operationCount = this.from.u32(path);
    const offered = this.from.raw(Math.ceil(operationCount / 8), path);
    return this.#object("definition", reference, slot.type, path, { reference, offered, operationCount });
  }

  struct(type: DescribedType, path: string, depth: number): Record<string, unknown> {
    if (depth > depthLimit) {
      throw new StagedFormError(path, "structs nest too deep");
    }
    const fields: Record<string, unknown> = {};
    for (const member of crossingMembers(type)) {
      setMember(fields, member.name, this.slot(member, joined(path, member.name), depth));
    }
    return fields;
  }

  #element(slot: Slot, path: string, depth: number): unknown {
    if (slot.element === DescribedKind.Struct) {
      return this.struct(typeNamed(this.description, slot.type, path), path, depth + 1);
    }
    if (slot.element === DescribedKind.Value) {
      return this.value(path, depth + 1);
    }
    return this.#scalar(slot.element, path);
  }

  slot(slot: Slot, path: string, depth: number): unknown {
    switch (slot.kind) {
      case DescribedKind.Text:
        return this.#text(path);
      case DescribedKind.Texts: {
        const count = this.from.u32(path);
        return count === stagedNull ? this.absent(slot.kind) : Array.from({ length: count }, (_, at) => this.#text(joined(path, at)));
      }
      case DescribedKind.Bytes: {
        const length = this.from.u32(path);
        return length === stagedNull ? this.absent(slot.kind) : this.from.raw(length, path);
      }
      case DescribedKind.Struct:
        return this.struct(typeNamed(this.description, slot.type, path), path, depth + 1);
      case DescribedKind.Pointer: {
        const present = this.from.u8(path);
        if (present > 1) {
          throw new StagedFormError(path, "a pointer's presence is neither 0 nor 1");
        }
        return present === 0 ? this.absent(slot.kind) : this.#element(slot, path, depth);
      }
      case DescribedKind.Array:
        return Array.from({ length: this.from.u32(path) }, (_, at) => this.#element(slot, joined(path, at), depth));
      case DescribedKind.Value:
        return this.value(path, depth + 1);
      case DescribedKind.Handle:
        return this.#object("handle", this.from.u64(path), slot.type, path);
      case DescribedKind.Definition:
      case DescribedKind.DescribedDefinition:
        return this.#definition(slot, path);
      case DescribedKind.Description:
        return this.#object("description", this.from.u64(path), null, path);
      default:
        return this.#scalar(slot.kind, path);
    }
  }

  answer(parameter: DescribedParameter, path: string): unknown {
    if (parameter.kind === DescribedKind.Pointer && parameter.element === DescribedKind.Struct) {
      return this.struct(typeNamed(this.description, parameter.type, path), path, 1);
    }
    return this.slot(parameter, path, 0);
  }
}

/**
 * Writes `values`, keyed by parameter name, as the staged part of `operation`, appending to `out`.
 *
 * @throws StagedFormError for a value its kind does not hold.
 */
export function writeStagedPart(
  description: Description,
  operation: number,
  part: StagedPart,
  values: Readonly<Record<string, unknown>>,
  out: StagedWriter,
  references?: StagedReferences,
): void {
  const writer = new PartWriter(description, out, references);
  for (const parameter of partParameters(description, operation, part)) {
    if (part === "inputs") {
      writer.slot(parameter, values[parameter.name], parameter.name, 0);
    } else {
      writer.answer(parameter, values[parameter.name], parameter.name);
    }
  }
}

/**
 * Reads the staged part of `operation` from `from`, keyed by parameter name.
 *
 * @param whole when set, a part that does not fill `from` to its end is refused.
 * @param absent what NULL reads as by the kind it stands for, as a bound definition answers it unless a caller keeps it
 * apart from an empty one.
 * @throws StagedFormError for bytes that are not the part.
 */
export function readStagedPart(
  description: Description,
  operation: number,
  part: StagedPart,
  from: StagedReader,
  references?: StagedReferences,
  whole = true,
  absent: (kind: number) => unknown = absentValue,
): Record<string, unknown> {
  const reader = new PartReader(description, from, references, absent);
  const values: Record<string, unknown> = {};
  for (const parameter of partParameters(description, operation, part)) {
    values[parameter.name] = part === "inputs" ? reader.slot(parameter, parameter.name, 0) : reader.answer(parameter, parameter.name);
  }
  if (whole && from.at !== from.end) {
    throw new StagedFormError("", "bytes follow the part");
  }
  return values;
}
