import koffi from "koffi";
import { Status } from "../../core/constants.js";
import { CallArena } from "./arena.js";
import { HandleHoldings } from "./handles.js";
import { DescribedKind, DescribedReturn, DescribedRole } from "./layout.js";
import { DescriptionLayoutError, type DescribedLayouts, type LaidOutType, type ReachPlan } from "./layouts.js";
import type { ReusedDefinitions } from "./made-definitions.js";
import { DescribedCallError } from "./outcome.js";
import type { DescribedOperation, DescribedParameter, Description } from "./reader.js";
import { isScalarKind, scalarFromC, scalarTypes } from "./scalars.js";
import { Carried, refuseUnknownNames, StructWriter, type StructContext } from "./structs.js";

type KoffiType = ReturnType<typeof koffi.opaque>;

/** The kinds an operation of a handed-in definition may take as an input, since the binding reads each one for its function. */
const readableKinds: readonly number[] = [
  DescribedKind.Context,
  DescribedKind.Text,
  DescribedKind.Texts,
  DescribedKind.Bytes,
  DescribedKind.Pointer,
  DescribedKind.Array,
];

/** How one parameter of a handed-in operation is read for the function it reaches. */
type ParameterRead =
  | { readonly role: "context" }
  | { readonly role: "count" }
  | { readonly role: "scalar"; readonly parameter: DescribedParameter }
  | { readonly role: "text"; readonly parameter: DescribedParameter }
  | { readonly role: "reached"; readonly parameter: DescribedParameter; readonly plan: ReachPlan; readonly countIndex: number };

/** One operation of a handed-in definition: where its function pointer lies, its prototype and how its inputs are read. */
interface HandedInOperation {
  readonly name: string;
  /** Its index in the description's operations, a release included. */
  readonly index: number;
  readonly offset: number;
  readonly proto: KoffiType;
  readonly reads: readonly ParameterRead[];
}

/** What a caller writes for one operation. */
type OfferedFunction = (input: Readonly<Record<string, unknown>>) => unknown;

/** An operation a caller offers, and what answers a call of it with a status. */
interface AnsweringFunction {
  readonly operation: HandedInOperation;
  readonly answer: (parameters: readonly unknown[]) => number;
}

/** Writes each function into `definition` as a callback of koffi's, which may be called only while this environment lives. */
function registerFunctions(definition: HandedInDefinition, functions: readonly AnsweringFunction[]): void {
  for (const { operation, answer } of functions) {
    const registered = koffi.register((...parameters: unknown[]) => answer(parameters), koffi.pointer(operation.proto));
    definition.onEnd(() => koffi.unregister(registered));
    koffi.encode(definition.pointer, operation.offset, "void *", registered);
  }
}

/** Writes each function into `definition` as one of a definition of `made`, which may be called whatever became of this environment. */
function takeFunctions(definition: HandedInDefinition, functions: readonly AnsweringFunction[], made: ReusedDefinitions): void {
  const answers = new Map(functions.map(({ operation, answer }) => [operation.index, answer] as const));
  const taken = made.take((operation, parameters) => answers.get(operation)?.(parameters) ?? Status.Refused);
  definition.onEnd(() => made.giveBack(taken));
  for (const { operation } of functions) {
    koffi.encode(definition.pointer, operation.offset, "void *", koffi.decode(taken.struct, operation.offset, "void *"));
  }
}

function refuse(definition: string, detail: string): DescriptionLayoutError {
  return new DescriptionLayoutError(definition, detail);
}

/**
 * The status a handed-in function's result is answered as: OK for nothing, the number it returned otherwise.
 *
 * @throws TypeError for a result that is neither nothing nor a status.
 */
function statusOf(result: unknown, where: string): number {
  if (result === undefined) {
    return Status.Ok;
  }
  if (typeof result === "number" && Number.isInteger(result) && result >= 0 && result <= 0x7fffffff) {
    return result;
  }
  throw new TypeError(`${where} answers a weivel_status as a number, or nothing for OK.`);
}

/** The status a handed-in function's error is answered as: the one a DescribedCallError carries, never OK, else REFUSED. */
function statusOfError(error: unknown): number {
  return error instanceof DescribedCallError && error.status !== Status.Ok ? error.status : Status.Refused;
}

/**
 * The shape of a definition a caller hands an operation, read once at the bind from the description nested for it:
 * its struct and one prototype and read plan per operation, shared by every definition handed in through it.
 *
 * @implNote Only inputs are bound: an operation of a handed-in definition that answers, refuses or takes a handle or
 * a definition is refused at the bind, since nothing yet hands one in that needs it.
 */
export class HandedInShape {
  readonly definition: string;
  readonly #type: LaidOutType;
  readonly #layouts: DescribedLayouts;
  readonly #operations: readonly HandedInOperation[];
  readonly #names: readonly string[];
  readonly #reading: StructContext;

  /** @throws DescriptionLayoutError for an operation taking what this binding does not read for a function. */
  constructor(description: Description, layouts: DescribedLayouts) {
    this.definition = description.definition;
    this.#layouts = layouts;
    this.#type = layouts.type(description.definition);
    this.#operations = description.operations
      .filter((operation) => operation.returns === DescribedReturn.Status)
      .map((operation) => this.#operationOf(operation, description.operations.indexOf(operation)));
    this.#names = this.#operations.map((operation) => operation.name);
    this.#reading = readingContext(layouts, description.definition);
  }

  #operationOf(operation: DescribedOperation, index: number): HandedInOperation {
    const counted = new Set(operation.parameters.flatMap((parameter) => (parameter.count === null ? [] : [parameter.count])));
    const reads = operation.parameters.map((parameter): ParameterRead => {
      this.#refuseUnreadable(operation, parameter);
      if (parameter.kind === DescribedKind.Context) {
        return { role: "context" };
      }
      if (counted.has(parameter.name)) {
        return { role: "count" };
      }
      if (isScalarKind(parameter.kind)) {
        return { role: "scalar", parameter };
      }
      if (parameter.kind === DescribedKind.Text) {
        return { role: "text", parameter };
      }
      const countIndex = parameter.count === null ? -1 : operation.parameters.findIndex((candidate) => candidate.name === parameter.count);
      return { role: "reached", parameter, plan: this.#layouts.planOf(parameter), countIndex };
    });
    const types = operation.parameters.map((parameter) => scalarTypes[parameter.kind] ?? (parameter.kind === DescribedKind.Text ? "const char *" : "void *"));
    return { name: operation.name, index, offset: operation.offset, proto: koffi.proto("int", types), reads };
  }

  #refuseUnreadable(operation: DescribedOperation, parameter: DescribedParameter): void {
    const where = `its handed-in ${this.definition}'s operation ${operation.name} takes ${parameter.name}`;
    if (parameter.role !== DescribedRole.Input) {
      throw refuse(this.definition, `${where} as an answer or a refusal, which a definition handed in does not answer yet`);
    }
    if (!isScalarKind(parameter.kind) && !readableKinds.includes(parameter.kind)) {
      throw refuse(this.definition, `${where} of kind ${parameter.kind}, which a definition handed in does not read yet`);
    }
  }

  /**
   * Builds the definition `functions` stand for in `arena`, borrowed for the one call it is handed to. Its functions are
   * those of one of `made`, or registered with koffi where there are none, and stay callable until the answer's `end`.
   *
   * @throws TypeError for anything but a plain object, a name the description gives no operation answering a status,
   * or a value there that is no function.
   */
  build(functions: unknown, where: string, arena: CallArena, made: ReusedDefinitions | undefined): HandedInDefinition {
    if (typeof functions !== "object" || functions === null || Array.isArray(functions)) {
      throw new TypeError(`${where} is a ${this.definition} handed in, written as an object of its operations.`);
    }
    refuseUnknownNames(functions as Record<string, unknown>, this.#names, where);
    const offered = this.#operations.flatMap((operation) => {
      const offeredFunction = (functions as Record<string, unknown>)[operation.name];
      if (offeredFunction !== undefined && typeof offeredFunction !== "function") {
        throw new TypeError(`${where}.${operation.name} is an operation, written as a function.`);
      }
      return offeredFunction === undefined ? [] : [{ operation, offeredFunction: offeredFunction as OfferedFunction }];
    });
    const block = arena.allocate(this.#type.described.size);
    if (this.#type.leadingSize) {
      koffi.encode(block, 0, "uint32_t", this.#type.described.size);
    }
    const definition = new HandedInDefinition(block);
    const answering = offered.map(({ operation, offeredFunction }): AnsweringFunction => ({
      operation,
      answer: (parameters) => definition.running(() => this.#call(operation, offeredFunction, parameters, `${where}.${operation.name}`)),
    }));
    try {
      if (made === undefined) {
        registerFunctions(definition, answering);
      } else {
        takeFunctions(definition, answering, made);
      }
    } catch (error) {
      definition.end();
      throw error;
    }
    return definition;
  }

  /**
   * @implNote What a function throws is answered as a status: koffi would answer 0, which is OK, for it, and the
   * provider would never learn it failed. A caller wanting the error reported catches it in its own function.
   */
  #call(operation: HandedInOperation, offeredFunction: OfferedFunction, parameters: readonly unknown[], where: string): number {
    const carried = new Carried(operation.name);
    try {
      return statusOf(offeredFunction(this.#inputOf(operation, parameters, carried)), where);
    } catch (error) {
      return statusOfError(error);
    } finally {
      carried.releaseAll();
    }
  }

  #inputOf(operation: HandedInOperation, parameters: readonly unknown[], carried: Carried): Record<string, unknown> {
    const input: Record<string, unknown> = {};
    const writer = new StructWriter(this.#reading, new CallArena());
    operation.reads.forEach((read, index) => {
      const given = parameters[index];
      if (read.role === "scalar") {
        input[read.parameter.name] = scalarFromC(read.parameter.kind, given);
      } else if (read.role === "text") {
        input[read.parameter.name] = given as string | null;
      } else if (read.role === "reached") {
        const count = read.countIndex < 0 ? 0 : Number(parameters[read.countIndex] as number | bigint);
        input[read.parameter.name] = readThrough(writer, read.plan, given as object | null, count, carried);
      }
    });
    return input;
  }

}

/** What a handed-in operation's inputs are read in: the nested description's layouts, and no definition bound. */
function readingContext(layouts: DescribedLayouts, definition: string): StructContext {
  const refuseDefinition = (): never => {
    throw new TypeError(`${definition} was handed a definition, which a definition handed in does not bind.`);
  };
  return { layouts, holdings: new HandleHoldings(), freeHandle: () => {}, bindCarried: refuseDefinition, bindDescribedCarried: refuseDefinition };
}

/** What `pointer` reaches, read as a member holding it would be, through a holder of one pointer freed at once. */
function readThrough(writer: StructWriter, plan: ReachPlan, pointer: object | null, count: number, carried: Carried): unknown {
  const holder = koffi.alloc("void *", 1) as object;
  try {
    koffi.encode(holder, 0, "void *", pointer);
    return writer.readReached(plan, holder, 0, pointer === null, count, carried);
  } finally {
    koffi.free(holder);
  }
}

/**
 * One definition a caller handed an operation: its struct, which lives as long as the call, and its functions, which
 * stay callable until `end` and every holder it was given has let go.
 *
 * @implNote Its functions are let go only once no call of them is running: one ended from inside its own call, as a
 * listener releasing its own subscription, is let go when that call returns.
 */
export class HandedInDefinition {
  readonly pointer: object;
  readonly #lettingGo: (() => void)[] = [];
  #running = 0;
  #holders = 0;
  #ending = false;

  constructor(pointer: object) {
    this.pointer = pointer;
  }

  /** Has `letGo` run once the functions go. */
  onEnd(letGo: () => void): void {
    this.#lettingGo.push(letGo);
  }

  /** Makes `call`, one of its functions, which keeps them callable meanwhile. */
  running(call: () => number): number {
    this.#running += 1;
    try {
      return call();
    } finally {
      this.#running -= 1;
      this.#letGoOnceIdle();
    }
  }

  /** Keeps the functions callable until the answered release, as a handle the same call answered does. */
  hold(): () => void {
    this.#holders += 1;
    let held = true;
    return () => {
      if (held) {
        held = false;
        this.#holders -= 1;
        this.#letGoOnceIdle();
      }
    };
  }

  /** Lets the functions go once every holder has, and no call of them runs. */
  end(): void {
    this.#ending = true;
    this.#letGoOnceIdle();
  }

  #letGoOnceIdle(): void {
    if (this.#ending && this.#holders === 0 && this.#running === 0) {
      this.#lettingGo.splice(0).forEach((letGo) => letGo());
    }
  }
}
