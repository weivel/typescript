import koffi from "koffi";
import { Status } from "../../core/constants.js";
import { runEach } from "../../core/each.js";
import { resolvedAnswer } from "./absent.js";
import { CallArena } from "./arena.js";
import { DescribedKind, DescribedRole } from "./layout.js";
import type { HandedInDefinition, HandedInShape } from "./handed-in.js";
import type { DescribedLayouts, LaidOutType, ReachPlan } from "./layouts.js";
import { none, DescribedCallError, OperationNotOfferedError, unreadableAnswer } from "./outcome.js";
import type { DescribedOperation, DescribedParameter } from "./reader.js";
import { isScalarKind, scalarForC, scalarTypes } from "./scalars.js";
import { Carried, littleEndian, refuseUnknownNames, scalarAt, StructWriter, type StructContext } from "./structs.js";
import { readValue, valueTreeRootOffset, valueTreeSize } from "./values.js";

type KoffiType = ReturnType<typeof koffi.opaque>;
type WorkerFunction = ReturnType<koffi.IKoffiLib["func"]>;

const pointerSize = koffi.sizeof("void *");
const releasePrototype = koffi.proto("void", ["void *", "void *"]);

/** A release of the definition: it takes the context and the one thing it frees, and returns nothing. */
export class ReleaseCall {
  constructor(
    readonly functionPointer: object | null,
    readonly context: object | null,
  ) {}

  /** Frees `pointer`; a release the provider left NULL frees nothing. */
  free(pointer: object): void {
    if (this.functionPointer === null) {
      return;
    }
    synchronously(() => koffi.call(this.functionPointer, releasePrototype, this.context, pointer));
  }
}

/** Counts the calls running on koffi's worker thread, so the binary they run in is not closed under them. */
export interface CallTracking {
  begin(): void;
  end(): void;
}

/** What one bound definition hands every call of an operation: its own function, context, releases and holdings. */
export interface OperationTarget {
  readonly symbol: string;
  readonly functionPointer: object | null;
  readonly context: object | null;
  readonly releases: ReadonlyMap<string, ReleaseCall>;
  readonly structs: StructContext;
  readonly calls: CallTracking;
  /** Whether the binary is still open to calls. */
  readonly isOpen: () => boolean;
  /** Whether the binary is still mapped, so a provider's release may still be called. */
  readonly canRelease: () => boolean;
  /**
   * Calls operation `operation` of the definition on the standard's pool, handed one pointer per parameter after the
   * context at `argumentsAddress`, answering the status it returned; absent where no pool was given.
   */
  readonly poolCall?: (operation: number, argumentsAddress: bigint) => Promise<number>;
}

/** How large a block an answer or a refusal is handed, and the size its leading `size` is set to, if it has one. */
interface BlockShape {
  readonly byteSize: number;
  readonly leadingSize: number | undefined;
}

/** What wraps each C call the binding makes on the calling thread; none until a host brackets them. */
let synchronousCallBracket: (<Answer>(call: () => Answer) => Answer) | undefined;

/**
 * Wraps every C call a bound definition makes on the calling thread from now on, so a host can tell the C side what the
 * call is made within: a wire's SERVE, whose cause a stand-in call it reaches must carry (records spec 10.7, rev 65).
 */
export function bracketSynchronousCalls(bracket: <Answer>(call: () => Answer) => Answer): void {
  synchronousCallBracket = bracket;
}

function synchronously<Answer>(call: () => Answer): Answer {
  return synchronousCallBracket === undefined ? call() : synchronousCallBracket(call);
}

/** Writes a scalar input into its slot as C passes it. */
function writeScalarSlot(view: DataView, at: number, kind: number, value: number | bigint): void {
  if (kind === DescribedKind.U32) {
    view.setUint32(at, Number(value), true);
  } else if (kind === DescribedKind.F64) {
    view.setFloat64(at, Number(value), true);
  } else if (kind === DescribedKind.I64) {
    view.setBigInt64(at, BigInt(value), true);
  } else {
    view.setBigUint64(at, BigInt(value), true);
  }
}

/** A block an operation hands its provider as an answer or a refusal, emptied before the call, its leading size set. */
class AnswerBlock {
  readonly block: object;
  readonly view: DataView;
  readonly #bytes: Uint8Array;

  constructor(readonly shape: BlockShape) {
    this.block = koffi.alloc("uint8_t", shape.byteSize) as object;
    const memory = koffi.view(this.block, shape.byteSize);
    this.view = new DataView(memory);
    this.#bytes = new Uint8Array(memory);
  }

  empty(): this {
    this.#bytes.fill(0);
    if (this.shape.leadingSize !== undefined) {
      this.view.setUint32(0, this.shape.leadingSize, littleEndian);
    }
    return this;
  }

  free(): void {
    koffi.free(this.block);
  }
}

const fixedBlocks = new FinalizationRegistry<readonly AnswerBlock[]>((blocks) => blocks.forEach((block) => block.free()));

/** An answer slot of an operation: what the provider writes into, and how it is read and freed. */
interface AnswerSlot {
  readonly parameter: DescribedParameter;
  readonly plan: ReachPlan;
  readonly shape: BlockShape;
  readonly type: LaidOutType | undefined;
}

/** The refusal of an operation, read for its `detail` and `fix` and freed by the release it names. */
interface RefusalSlot {
  readonly parameter: DescribedParameter;
  readonly shape: BlockShape;
  readonly type: LaidOutType;
}

/** The blocks one call hands its provider: one per answer slot, in slot order, and the refusal's. */
interface CallBlocks {
  readonly answers: readonly AnswerBlock[];
  readonly refusal: AnswerBlock | undefined;
  /** Whether the blocks were allocated for this call alone, so the call frees them. */
  readonly ownedByCall: boolean;
}

/** What one parameter is handed, worked out at the bind. */
type ParameterStep =
  | { readonly role: "context" }
  | { readonly role: "answer"; readonly answerIndex: number }
  | { readonly role: "refusal" }
  | { readonly role: "count"; readonly parameter: DescribedParameter }
  | { readonly role: "scalar"; readonly parameter: DescribedParameter }
  | { readonly role: "reached"; readonly parameter: DescribedParameter; readonly plan: ReachPlan; readonly countIndex: number }
  | { readonly role: "handedIn"; readonly parameter: DescribedParameter; readonly shape: HandedInShape };

/** Lets go of what one call was handed, all of it whatever fails. */
function letGoOf(arena: CallArena, handedIn: readonly HandedInDefinition[]): void {
  runEach([...handedIn.map((definition) => () => definition.end()), () => arena.free()], "What the call was handed could not be let go fully.");
}

/** The status `worker` answers on koffi's worker thread, or a rejection when koffi does not take the call. */
function statusFromWorker(worker: WorkerFunction, parameters: readonly unknown[]): Promise<number> {
  return new Promise((resolve, reject) => {
    worker.async(...parameters, (error: unknown, status: number) => {
      if (error !== null && error !== undefined) {
        reject(error);
      } else {
        resolve(status);
      }
    });
  });
}

/** What a caller of the bound object's method hands it: one value per input parameter, keyed by its name. */
export type OperationInput = Readonly<Record<string, unknown>>;

/** How an operation is called: on the calling thread, or on koffi's worker thread for one its description marks blocking. */
export interface OperationOptions {
  readonly blocking: boolean;
  /** Whether its provider calls a definition handed in during the call alone, never after it. */
  readonly borrows: boolean;
  /** The operation's index in its description's operations, a release included. */
  readonly index: number;
  /** The shape of a definition handed in as an input, by the definition its parameter names. */
  readonly handedIn: (definition: string | null) => HandedInShape;
}

/**
 * One operation of a described definition, its prototype, its parameter steps and its answer and refusal shapes built
 * once at the bind, from a description the standard's check passed, and shared by every definition the description
 * binds.
 *
 * @implNote An operation that runs on the calling thread and whose answer carries no definition hands its provider
 * the same blocks on every call: a call runs to its end there, and every answer is copied out and released before the
 * call returns. A call made while another holds them, from a getter of its input or a function handed in, gets blocks of
 * its own. A blocking operation allocates its blocks per call, since calls may overlap on the worker thread, and so
 * does an operation whose answer may carry a definition, since that answer lives until its caller releases it.
 */
export class OperationCall {
  readonly name: string;
  /** The parameters a caller writes: every input but the context and a size counting another parameter. */
  readonly inputNames: readonly string[];
  readonly blocking: boolean;
  /** Whether an answer of this operation may carry a definition, and so lives until its caller releases it. */
  readonly keepsAnswers: boolean;
  /** The answer parameters, in the order the operation takes them. */
  readonly answerParameters: readonly DescribedParameter[];
  readonly #operation: DescribedOperation;
  readonly #proto: KoffiType;
  readonly #counted: ReadonlySet<string>;
  readonly #steps: readonly ParameterStep[];
  readonly #answers: readonly AnswerSlot[];
  readonly #refusal: RefusalSlot | undefined;
  readonly #fixed: CallBlocks | undefined;
  readonly #workers = new Map<bigint, WorkerFunction>();
  readonly #handedIn: (definition: string | null) => HandedInShape;
  /** Whether every parameter after the context is a scalar, an answer or a refusal, so the pool can be handed it. */
  readonly #poolable: boolean;
  readonly #operationIndex: number;
  readonly #borrows: boolean;
  #calling = false;

  /** @throws DescriptionLayoutError for a parameter reaching an element this binding cannot marshal. */
  constructor(
    readonly definition: string,
    operation: DescribedOperation,
    readonly layouts: DescribedLayouts,
    options: OperationOptions,
  ) {
    this.name = operation.name;
    this.blocking = options.blocking;
    this.#operationIndex = options.index;
    this.#borrows = options.borrows;
    this.#handedIn = options.handedIn;
    this.#operation = operation;
    this.#counted = new Set(operation.parameters.flatMap((parameter) => (parameter.count === null ? [] : [parameter.count])));
    operation.parameters.forEach((parameter) =>
      this.layouts.refuseUnreachableElement(parameter.kind, parameter.element, parameter.type, `its operation ${this.name}'s ${parameter.name}`),
    );
    this.inputNames = operation.parameters
      .filter((parameter) => parameter.role === DescribedRole.Input && parameter.kind !== DescribedKind.Context && !this.#counted.has(parameter.name))
      .map((parameter) => parameter.name);
    const answers: AnswerSlot[] = [];
    let refusal: RefusalSlot | undefined;
    this.#steps = operation.parameters.map((parameter) => {
      if (parameter.role === DescribedRole.Answer && parameter.kind !== DescribedKind.Context) {
        answers.push(this.#answerSlot(parameter));
        return { role: "answer", answerIndex: answers.length - 1 };
      }
      if (parameter.role === DescribedRole.Refusal) {
        const type = this.layouts.type(parameter.type);
        refusal = { parameter, type, shape: { byteSize: type.described.size, leadingSize: sizeOf(type) } };
        return { role: "refusal" };
      }
      return this.#stepOf(parameter);
    });
    this.#answers = answers;
    this.#refusal = refusal;
    this.answerParameters = answers.map((slot) => slot.parameter);
    this.#poolable =
      this.#steps[0]?.role === "context" && this.#steps.slice(1).every((step) => step.role === "scalar" || step.role === "answer" || step.role === "refusal");
    this.keepsAnswers = answers.some((slot) => this.layouts.carriesDefinition(slot.parameter));
    if (!this.blocking && !this.keepsAnswers) {
      this.#fixed = this.#allocateBlocks(false);
      fixedBlocks.register(this, [...this.#fixed.answers, ...(this.#fixed.refusal === undefined ? [] : [this.#fixed.refusal])]);
    }
    this.#proto = koffi.proto(
      "int",
      this.#steps.map((step) => (step.role === "scalar" || step.role === "count" ? scalarTypes[step.parameter.kind]! : step.role === "reached" ? this.layouts.inputCallType(step.plan) : "void *")),
    );
  }

  #stepOf(parameter: DescribedParameter): ParameterStep {
    if (parameter.kind === DescribedKind.Context) {
      return { role: "context" };
    }
    if (this.#counted.has(parameter.name)) {
      return { role: "count", parameter };
    }
    if (isScalarKind(parameter.kind)) {
      return { role: "scalar", parameter };
    }
    if (parameter.kind === DescribedKind.Definition) {
      return { role: "handedIn", parameter, shape: this.#handedIn(parameter.type) };
    }
    const countIndex = parameter.count === null ? -1 : this.#operation.parameters.findIndex((candidate) => candidate.name === parameter.count);
    return { role: "reached", parameter, plan: this.layouts.planOf(parameter), countIndex };
  }

  #answerSlot(parameter: DescribedParameter): AnswerSlot {
    const plan = this.layouts.planOf(parameter);
    if (parameter.kind === DescribedKind.Pointer) {
      const type = this.layouts.type(parameter.type);
      return { parameter, plan, type, shape: { byteSize: type.described.size, leadingSize: sizeOf(type) } };
    }
    if (parameter.kind === DescribedKind.Value) {
      return { parameter, plan, type: undefined, shape: { byteSize: valueTreeSize, leadingSize: valueTreeSize } };
    }
    return { parameter, plan, type: undefined, shape: { byteSize: Math.max(pointerSize, 8), leadingSize: undefined } };
  }

  #allocateBlocks(ownedByCall: boolean): CallBlocks {
    return {
      answers: this.#answers.map((slot) => new AnswerBlock(slot.shape)),
      refusal: this.#refusal === undefined ? undefined : new AnswerBlock(this.#refusal.shape),
      ownedByCall,
    };
  }

  /** Blocks emptied for one call: the operation's own fixed ones unless a call holds them, or ones for this call alone. */
  #blocksForCall(fixedAreHeld = false): CallBlocks {
    const blocks = (fixedAreHeld ? undefined : this.#fixed) ?? this.#allocateBlocks(true);
    blocks.answers.forEach((block) => block.empty());
    blocks.refusal?.empty();
    return blocks;
  }

  /**
   * Calls the operation with `input` through `target`, every answer copied out before it settles, and released then
   * unless it carries a definition, which lives until the caller calls the answer's `release()`. A blocking operation
   * runs on koffi's worker thread and answers a promise; every other one runs to its end before this returns.
   *
   * @returns the answer on OK, `none` on NONE.
   * @throws DescribedCallError for any other status, and of OUTCOME_UNKNOWN for an answer that cannot be read; TypeError for an input its parameter does not hold, a name it
   * does not take or structs nested deeper than the standard's limit, and OperationNotOfferedError for an operation
   * the provider does not offer, each the caller's mistake, refused before anything is called.
   */
  invoke(input: OperationInput, target: OperationTarget): unknown {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      throw new TypeError(`${this.name} takes its inputs as one object, keyed by parameter name.`);
    }
    if (target.functionPointer === null) {
      throw new OperationNotOfferedError(this.definition, this.name);
    }
    if (this.blocking && this.#poolable) {
      return this.#invokeCounted(input, target, target.functionPointer);
    }
    refuseUnknownNames(input, this.inputNames, `${this.name}'s input`);
    return this.blocking ? this.#invokeOnWorker(input, target, target.functionPointer) : this.#invokeHere(input, target, target.functionPointer);
  }

  #invokeHere(input: OperationInput, target: OperationTarget, functionPointer: object): unknown {
    const nested = this.#calling;
    this.#calling = true;
    const arena = new CallArena();
    const blocks = this.#blocksForCall(nested);
    const handedIn: HandedInDefinition[] = [];
    let called = false;
    try {
      const writer = new StructWriter(target.structs, arena);
      const parameters = this.#prepare(writer, input, blocks, target.context, handedIn);
      const status = synchronously(() => koffi.call(functionPointer, this.#proto, ...parameters)) as number;
      called = true;
      return this.#outcome(writer, status, blocks, target, false, handedIn);
    } finally {
      this.#calling = nested;
      if (!called) {
        this.#freeOwned(blocks);
      }
      letGoOf(arena, handedIn);
    }
  }

  /**
   * Calls the operation on koffi's worker thread. What the call holds is given back however it ends, also when koffi,
   * whose queue is bounded, takes no more calls and throws.
   */
  async #invokeOnWorker(input: OperationInput, target: OperationTarget, functionPointer: object): Promise<unknown> {
    const arena = new CallArena();
    const blocks = this.#blocksForCall();
    const handedIn: HandedInDefinition[] = [];
    target.calls.begin();
    try {
      let status: number;
      let writer: StructWriter;
      try {
        writer = new StructWriter(target.structs, arena);
        const parameters = this.#prepare(writer, input, blocks, target.context, handedIn);
        status = await statusFromWorker(this.#workerOf(functionPointer), parameters);
      } catch (error) {
        this.#freeOwned(blocks);
        throw error;
      }
      return this.#outcome(writer, status, blocks, target, !target.isOpen(), handedIn);
    } finally {
      try {
        letGoOf(arena, handedIn);
      } finally {
        target.calls.end();
      }
    }
  }

  /**
   * Calls a blocking operation the pool can take, on the pool where one was given.
   *
   * @implNote The call counts as running before its input is read: reading it runs the caller's code, which may release
   * the very answer that holds the definition and the calls prepared for it.
   */
  async #invokeCounted(input: OperationInput, target: OperationTarget, functionPointer: object): Promise<unknown> {
    target.calls.begin();
    try {
      refuseUnknownNames(input, this.inputNames, `${this.name}'s input`);
      const { poolCall } = target;
      return await (poolCall === undefined ? this.#invokeOnWorker(input, target, functionPointer) : this.#invokeOnPool(input, target, poolCall));
    } finally {
      target.calls.end();
    }
  }

  /**
   * Calls the operation on the standard's pool, never libuv's (records spec 10.7, B2), its parameters laid out as the
   * standard's calls take them: a slot per parameter after the context, and a pointer to each. What the call holds is
   * given back however it ends, also when the pool refuses it by throwing.
   */
  async #invokeOnPool(input: OperationInput, target: OperationTarget, poolCall: NonNullable<OperationTarget["poolCall"]>): Promise<unknown> {
    const arena = new CallArena();
    const blocks = this.#blocksForCall();
    const writer = new StructWriter(target.structs, arena);
    const count = this.#steps.length - 1;
    const memory = koffi.alloc("uint8_t", Math.max(1, count * 16)) as object;
    const view = new DataView(koffi.view(memory, Math.max(1, count * 16)));
    const base = koffi.address(memory);
    try {
      let status: number;
      try {
        const parameters = this.#prepare(writer, input, blocks, target.context, []);
        this.#steps.slice(1).forEach((step, at) => {
          const value = parameters[at + 1];
          if (step.role === "scalar") {
            writeScalarSlot(view, at * 8, step.parameter.kind, value as number | bigint);
          } else {
            view.setBigUint64(at * 8, value === null ? 0n : koffi.address(value as object), true);
          }
          view.setBigUint64(count * 8 + at * 8, base + BigInt(at * 8), true);
        });
        status = await poolCall(this.#operationIndex, base + BigInt(count * 8));
      } catch (error) {
        this.#freeOwned(blocks);
        throw error;
      }
      return this.#outcome(writer, status, blocks, target, !target.isOpen(), []);
    } finally {
      koffi.free(memory);
      arena.free();
    }
  }

  /** The operation at `functionPointer` as a koffi function, whose `async` calls it on the worker thread. */
  #workerOf(functionPointer: object): WorkerFunction {
    const address = koffi.address(functionPointer);
    let worker = this.#workers.get(address);
    if (worker === undefined) {
      worker = koffi.decode(functionPointer, this.#proto) as WorkerFunction;
      this.#workers.set(address, worker);
    }
    return worker;
  }

  #prepare(writer: StructWriter, input: OperationInput, blocks: CallBlocks, context: object | null, handedIn: HandedInDefinition[]): unknown[] {
    const parameters = new Array<unknown>(this.#steps.length);
    this.#steps.forEach((step, index) => {
      switch (step.role) {
        case "context":
          parameters[index] = context;
          return;
        case "answer":
          parameters[index] = blocks.answers[step.answerIndex]!.block;
          return;
        case "refusal":
          parameters[index] = blocks.refusal!.block;
          return;
        case "count":
          parameters[index] ??= 0;
          return;
        case "scalar":
          parameters[index] = scalarForC(step.parameter.kind, input[step.parameter.name], `${this.name}'s ${step.parameter.name}`);
          return;
        case "handedIn": {
          const definition = step.shape.build(input[step.parameter.name], `${this.name}'s ${step.parameter.name}`, writer.arena);
          handedIn.push(definition);
          parameters[index] = definition.pointer;
          return;
        }
        case "reached": {
          const written = writer.written(step.plan, input[step.parameter.name], `${this.name}'s ${step.parameter.name}`, true);
          parameters[index] = written.value;
          if (step.countIndex >= 0) {
            parameters[step.countIndex] = written.count;
          }
        }
      }
    });
    return parameters;
  }

  /**
   * @param releasedAtOnce whether the binary closed to calls while a worker call ran: the call still answers, and every
   * handle and carried definition it answered is released at once, since the unload that would release them has run.
   * @param handedIn the definitions the caller handed in, held as long as the standard lets the provider call them: not
   * past the call when it borrows them, else by every handle it answered, and with none answered by the holdings of
   * what the call was made through, until its release.
   */
  #outcome(writer: StructWriter, status: number, blocks: CallBlocks, target: OperationTarget, releasedAtOnce: boolean, handedIn: readonly HandedInDefinition[]): unknown {
    const keptIn = this.#borrows ? [] : handedIn;
    const carried = new Carried(this.name, keptIn);
    let kept = false;
    try {
      if (status === Status.Ok) {
        const answer = this.#readAnswers(writer, blocks, carried);
        if (carried.handles.length === 0) {
          keptIn.forEach((definition) => {
            const letGo = definition.hold();
            target.structs.holdings.keep((freed) => {
              letGo();
              freed();
            });
          });
        }
        kept = carried.keepsAnswer;
        const answered = kept ? this.#keep(answer as object, carried, blocks, target) : answer;
        if (releasedAtOnce) {
          carried.handles.forEach((handle) => handle.release());
          if (kept) {
            (answered as { release(): void }).release();
          }
        }
        return answered;
      }
      if (status === Status.None) {
        return none;
      }
      throw this.#failure(status, blocks.refusal);
    } catch (error) {
      carried.releaseAll();
      throw error;
    } finally {
      if (!kept) {
        this.#releaseAnswers(blocks, target);
      }
      this.#releaseRefusal(blocks, target);
      if (!kept && blocks.ownedByCall) {
        blocks.answers.forEach((block) => block.free());
      }
    }
  }

  /**
   * Gives an answer that carries a definition its own `release()`, kept among the holdings of what it was got through
   * so their release releases it too: releasing ends every definition it carried, and once each has no call running
   * and what was got through it is freed, frees the answer through the release its description names.
   */
  #keep(answer: object, carried: Carried, blocks: CallBlocks, target: OperationTarget): object {
    const held = target.structs.holdings.keep((freed) => {
      carried.released = true;
      let ending = carried.definitions.length;
      const releaseAnswer = (): void => {
        if (target.canRelease()) {
          this.#releaseAnswers(blocks, target);
        }
        blocks.answers.forEach((block) => block.free());
        freed();
      };
      if (ending === 0) {
        releaseAnswer();
        return;
      }
      carried.definitions.forEach((definition) =>
        definition.end(() => {
          ending -= 1;
          if (ending === 0) {
            releaseAnswer();
          }
        }),
      );
    });
    Object.defineProperty(answer, "release", { value: () => held.release() });
    carried.definitions.forEach((definition) => Object.freeze(definition.bound));
    return answer;
  }

  #freeOwned(blocks: CallBlocks): void {
    if (blocks.ownedByCall) {
      blocks.answers.forEach((block) => block.free());
      blocks.refusal?.free();
    }
  }

  /** @throws DescribedCallError of OUTCOME_UNKNOWN for an answer that cannot be read, since its provider ran. */
  #readAnswers(writer: StructWriter, blocks: CallBlocks, carried: Carried): unknown {
    try {
      return resolvedAnswer(this.#answers.map((slot, index) => ({ name: slot.parameter.name, kind: slot.parameter.kind, value: this.#readAnswer(writer, slot, blocks.answers[index]!, carried) })));
    } catch (error) {
      throw unreadableAnswer(this.name, error);
    }
  }

  #readAnswer(writer: StructWriter, slot: AnswerSlot, block: AnswerBlock, carried: Carried): unknown {
    const { parameter } = slot;
    if (slot.type !== undefined) {
      return writer.readStruct(block.block, block.view, 0, slot.type, carried);
    }
    if (parameter.kind === DescribedKind.Value) {
      return readValue(block.block, valueTreeRootOffset);
    }
    if (isScalarKind(parameter.kind)) {
      return scalarAt(block.view, 0, parameter.kind);
    }
    return writer.readReached(slot.plan, block.block, 0, isNullPointer(block.view), 0, carried);
  }

  /** A struct or tree answer is freed through what was handed in; the check lets no scalar or text answer name a release. */
  #releaseAnswers(blocks: CallBlocks, target: OperationTarget): void {
    this.#answers.forEach((slot, index) => {
      const { parameter } = slot;
      if (parameter.release !== null && parameter.kind !== DescribedKind.Handle) {
        target.releases.get(parameter.release)!.free(blocks.answers[index]!.block);
      }
    });
  }

  #releaseRefusal(blocks: CallBlocks, target: OperationTarget): void {
    if (this.#refusal?.parameter.release != null) {
      target.releases.get(this.#refusal.parameter.release)!.free(blocks.refusal!.block);
    }
    if (blocks.ownedByCall) {
      blocks.refusal?.free();
    }
  }

  #failure(status: number, refusal: AnswerBlock | undefined): DescribedCallError {
    if (status !== Status.Refused || refusal === undefined || this.#refusal === undefined) {
      return new DescribedCallError(this.name, status, null, null);
    }
    const members = this.#refusal.type.members;
    const text = (name: string): string | null => koffi.decode(refusal.block, members.get(name)!.offset, "const char *") as string | null;
    return new DescribedCallError(this.name, status, text("detail"), text("fix"));
  }
}

function sizeOf(type: LaidOutType): number | undefined {
  return type.leadingSize ? type.described.size : undefined;
}

function isNullPointer(view: DataView): boolean {
  return pointerSize === 8 ? view.getBigUint64(0, littleEndian) === 0n : view.getUint32(0, littleEndian) === 0;
}
