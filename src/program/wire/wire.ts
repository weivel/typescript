import { AsyncLocalStorage } from "node:async_hooks";
import { Status } from "../../core/constants.js";
import { resolvedAnswer } from "../../host/description/absent.js";
import { DescribedKind, DescribedReturn } from "../../host/description/layout.js";
import { bracketSynchronousCalls } from "../../host/description/operations.js";
import { DescribedCallError, none, OperationNotOfferedError, unreadableAnswer } from "../../host/description/outcome.js";
import type { DescribedParameter, Description } from "../../host/description/reader.js";
import type { Standard } from "../../standard/index.js";
import type { ConnectAnswer, WireAddon, WireAddonModule } from "./addon.js";
import { endedWhyOf, engineVersionRead, EngineOutcome, type EndedWhy, LogLevel, RecordKind, RecordReader } from "./records.js";
import { partParameters, readStagedPart, StagedFormError, StagedReader, StagedWriter, writeStagedPart, type StagedPart, type StagedReferences } from "./staged.js";

/** What the wire tells its host, each on the event loop as its record is drained. */
export interface WireListener {
  mirror?(mirror: WireMirror): void;
  withdrawn?(mirror: number): void;
  listed?(connection: number, providers: number): void;
  /** `exportId` is the export the connection served, 0 for an import's. */
  ended?(connection: number, why: EndedWhy, detail: string, exportId: number): void;
  cancelsRan?(connection: number): void;
  log?(level: "info" | "warning", text: string): void;
}

/** One provider another program lists: its mirror's id, and per capability the object its calls cross through. */
export interface WireMirror {
  readonly id: number;
  readonly connection: number;
  readonly importName: string;
  readonly identity: string;
  readonly capabilities: readonly { readonly capability: string; readonly entry: number; readonly implementation: object }[];
}

/** A handle another program answered, released across by its own `release()`, once however often that is called. */
export interface WireHandle {
  readonly reference: number;
  release(): void;
}

/** Why the engine took no call, in the words a C caller's stand-in answers for the same outcome. */
function uncalledReason(outcome: number): string {
  if (outcome === EngineOutcome.Ended) return "the connection to the program providing it ended";
  if (outcome === EngineOutcome.Refused) return "too many things are held or in flight across this connection";
  return `the call could not be made, outcome ${outcome}`;
}

interface Contract {
  readonly description: Description;
  readonly pointer: bigint;
}

interface PendingCall {
  readonly description: Description;
  readonly operation: number;
  readonly connection: number;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

/** A call served and not answered yet, with what an answer of it is staged with. */
interface ServedCall {
  readonly description: Description;
  readonly operation: number;
}

/** What a thrown value says; one that cannot be read as text says so. */
function thrownText(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    return "a value with no text";
  }
}

/** What a served call is settled with whose method was never begun, since the wire closed first. */
const unbegun = Symbol("unbegun");

interface RecordBatch {
  at: number;
  readonly length: number;
}

/** What gives a provider back what it handed out; the rest tells a listener of a wire it closed itself. */
const actedOnWhileClosing: ReadonlySet<number> = new Set([RecordKind.Serve, RecordKind.Release, RecordKind.LetGo, RecordKind.ProviderIdle]);

interface ServedCapability {
  readonly description: Description;
  readonly implementation: Record<string, unknown>;
}

interface ServedProvider {
  readonly capabilities: readonly ServedCapability[];
  idle?: () => void;
  readonly idled: Promise<void>;
}

interface Adopted {
  readonly object: object;
  readonly reference: number;
  readonly generation: number;
}

/** WEIVEL_STANDARD_DESCRIBED_POINTER answers count as one part each, and a held id precedes each that holds one. */
function heldAnswerCount(description: Description, operation: number): number {
  return partParameters(description, operation, "answers").filter((parameter) => parameter.release !== null && (parameter.kind >= DescribedKind.Definition || reachesDefinitions(description, parameter.type))).length;
}

function reachesDefinitions(description: Description, type: string | null, seen = new Set<string>()): boolean {
  if (type === null || seen.has(type)) {
    return false;
  }
  seen.add(type);
  const struct = description.types.find((candidate) => candidate.name === type);
  return (struct?.members ?? []).some((member) => member.kind >= DescribedKind.Definition || reachesDefinitions(description, member.type, seen));
}

/** The answer a bound call resolves with. */
function answerOf(description: Description, operation: number, values: Record<string, unknown>): unknown {
  return resolvedAnswer(partParameters(description, operation, "answers").map(({ name, kind }) => ({ name, kind, value: values[name] })));
}

function answerValues(description: Description, operation: number, answered: unknown): Record<string, unknown> {
  const names = partParameters(description, operation, "answers").map((parameter) => parameter.name);
  if (names.length === 1) {
    return { [names[0]!]: answered };
  }
  return (answered ?? {}) as Record<string, unknown>;
}

/** The answers of an operation that are handles, each with the operation that releases it. */
function handleAnswers(description: Description, operation: number): readonly (DescribedParameter & { readonly release: string })[] {
  return partParameters(description, operation, "answers").filter(
    (parameter): parameter is DescribedParameter & { readonly release: string } => parameter.kind === DescribedKind.Handle && parameter.release !== null,
  );
}

function offers(mask: Uint8Array, operation: number): boolean {
  return ((mask[operation >> 3] ?? 0) & (1 << (operation & 7))) !== 0;
}

/**
 * The SERVE whose handler is running and the wire it came over, so a call it makes carries that SERVE's cause (spec
 * 10.7, revs 63 and 65).
 *
 * @implNote An async context rather than a variable set around the handler: a handler awaits, and a call it makes
 * after an await must still name its SERVE, while a call another handler makes meanwhile must not. A call the
 * handler leaves behind after it answered names a SERVE already answered, which the engine treats as none.
 */
const serving = new AsyncLocalStorage<{ readonly addon: WireAddon; readonly call: number }>();

/** The SERVE a call made on `addon` is made within, 0 for none. */
function withinOn(addon: WireAddon): number {
  const served = serving.getStore();
  return served !== undefined && served.addon === addon ? served.call : 0;
}

bracketSynchronousCalls((call) => {
  const served = serving.getStore();
  if (served === undefined) {
    return call();
  }
  let previous: bigint;
  try {
    previous = served.addon.enterServe(served.call);
  } catch {
    return call();
  }
  try {
    return call();
  } finally {
    served.addon.leaveServe(previous);
  }
});

/**
 * The wire engine bound to this event loop through the addon: the loop is marked and drains every record, a
 * JavaScript consumer's call is one crossing, and a JavaScript provider is served from SERVE records (spec 10.6).
 */
export class Wire {
  readonly #addon: WireAddon;
  readonly #module: WireAddonModule;
  readonly #listener: WireListener;
  readonly #contracts = new Map<string, Contract>();
  readonly #pending = new Map<number, PendingCall>();
  readonly #providers = new Map<number, ServedProvider>();
  readonly #providerIds = new Map<number, number>();
  readonly #adoptedByToken = new Map<number, Adopted>();
  readonly #tokenOfObject = new Map<object, number>();
  readonly #handles = new Map<number, WireHandle>();
  /** The connection each held handle came over, so its end forgets them; the answer being read names it. */
  readonly #handleConnections = new Map<number, number>();
  #readingConnection = 0;
  readonly #exports: number[] = [];
  /** Connections whose end was told and that the pump may still list, since a pool thread tells the pump. */
  readonly #endedButListed = new Set<number>();
  readonly #staging: StagedWriter;
  /** The calls served and not answered yet; one `close` answered is gone. */
  readonly #serving = new Map<number, ServedCall>();
  /** The objects each method was handed as handles, from its beginning until it settled, the wire's close included. */
  readonly #running = new Map<number, ReadonlySet<object>>();
  /** How many running methods each object was handed to. */
  readonly #holders = new Map<object, number>();
  /** The releases of an object that wait for its holders, which only a closed wire has: before, the engine holds them. */
  readonly #heldReleases = new Map<object, (() => void)[]>();
  /** Where the objects the inputs being read name as handles are noted. */
  #handed: Set<object> | undefined;
  /** What the records being acted on hold that was not acted on yet. */
  #batch: RecordBatch | undefined;
  #records: ArrayBuffer;
  #recordBytes: Uint8Array;
  #recordView: DataView;
  #nextToken = 1;
  #deadline: ReturnType<typeof setTimeout> | undefined;
  readonly #alive: ReturnType<typeof setInterval>;
  #open = true;

  /**
   * @param withdrawalMilliseconds how long a withdrawn provider waits for its importers before their connections are
   * ended; the engine's 30 seconds when absent.
   */
  constructor(addon: WireAddonModule, standard: Standard, listener: WireListener, withdrawalMilliseconds?: number) {
    this.#module = addon;
    this.#listener = listener;
    if (addon.engineVersion !== engineVersionRead) {
      throw new Error(`The weivel wire addon was built for version ${addon.engineVersion} of the wire engine, and this package reads version ${engineVersionRead}.`);
    }
    const tables = standard.wireTables(addon.engineVersion);
    if (tables === undefined) {
      throw new Error(`The standard at ${standard.path} serves no wire engine of version ${addon.engineVersion}.`);
    }
    this.#staging = new StagedWriter(64 * 1024);
    this.#records = new ArrayBuffer(256 * 1024);
    this.#recordBytes = new Uint8Array(this.#records);
    this.#recordView = new DataView(this.#records);
    this.#addon = addon.open(tables.engine, tables.pump, tables.pool, tables.refusalRelease, this.#staging.buffer, this.#records, (length) => this.#dispatch(length), ...(withdrawalMilliseconds === undefined ? [] : [withdrawalMilliseconds]));
    this.#alive = setInterval(() => {}, 1 << 30);
  }

  /** Hands the engine the contract a loaded library publishes; the engine's outcome. */
  contract(capability: string, description: Description, pointer: bigint): number {
    const outcome = this.#addon.contract(capability, pointer);
    if (outcome === EngineOutcome.Done) {
      this.#contracts.set(capability, { description, pointer });
    }
    return outcome;
  }

  hasContract(capability: string): boolean {
    return this.#contracts.has(capability);
  }

  /** Registers an export and listens at its endpoint; the export's id, or the refusal's detail. */
  listen(capabilities: readonly string[], endpoint: string, secret: Uint8Array): number | string {
    this.#addon.advance();
    const exportId = this.#addon.exportCapabilities(capabilities, endpoint, secret);
    if (exportId < 0) {
      return `the engine refused the export, outcome ${-exportId}`;
    }
    this.#exports.push(exportId);
    return this.#addon.listen(exportId, endpoint, secret) ?? exportId;
  }

  /**
   * Connects an import away from the event loop, `secret` copied before this returns; undefined, nothing begun, when
   * there was no memory or no thread for it. The listener may hear of the connection before the answer arrives.
   */
  connect(endpoint: string, secret: Uint8Array): Promise<ConnectAnswer> | undefined {
    this.#addon.advance();
    return this.#addon.connect(endpoint, secret);
  }

  /** Gives up every connect that waits; each answers ENDED soon, unless it had connected just before. */
  stopConnecting(): void {
    this.#addon.stopConnecting();
  }

  end(connection: number): void {
    this.#addon.end(connection);
  }

  /** The connections accepted for the export whose end the listener was not told. */
  accepted(exportId: number): number[] {
    return this.#addon.accepted(exportId).filter((connection) => !this.#endedButListed.has(connection));
  }

  #noteEnded(connection: number): void {
    const listed = new Set(this.#exports.flatMap((exportId) => this.#addon.accepted(exportId)));
    for (const ended of this.#endedButListed) {
      if (!listed.has(ended)) {
        this.#endedButListed.delete(ended);
      }
    }
    if (listed.has(connection)) {
      this.#endedButListed.add(connection);
    }
  }

  /**
   * Serves a JavaScript plugin's implementations to every connection of the export: the provider's id, or undefined
   * when the engine refused it.
   */
  provide(exportId: number, importName: string, identity: string, implementations: ReadonlyMap<string, object>): number | undefined {
    const capabilities = [...implementations.keys()].filter((capability) => this.#contracts.has(capability));
    if (capabilities.length === 0) {
      return undefined;
    }
    const token = this.#nextToken++;
    const id = this.#addon.provide(exportId, importName, identity, capabilities, token);
    if (id < 0) {
      return undefined;
    }
    let idle: () => void = () => {};
    const idled = new Promise<void>((resolve) => {
      idle = resolve;
    });
    this.#providers.set(token, {
      capabilities: capabilities.map((capability) => ({
        description: this.#contracts.get(capability)!.description,
        implementation: implementations.get(capability) as Record<string, unknown>,
      })),
      idle,
      idled,
    });
    this.#providerIds.set(id, token);
    return id;
  }

  /** Withdraws a provider: what resolves once every call into it returned and everything it answered was released. */
  withdraw(provider: number): Promise<void> {
    const token = this.#providerIds.get(provider);
    this.#addon.advance();
    if (token === undefined || this.#addon.withdraw(provider) !== EngineOutcome.Done) {
      return Promise.resolve();
    }
    return this.#providers.get(token)!.idled;
  }

  /**
   * The address of the C definition standing for a mirror's entry, which a C caller in this program calls as the
   * provider's own (spec 10.7); null for an entry the engine no longer knows.
   */
  standIn(entry: number): bigint | null {
    return this.#addon.standIn(entry);
  }

  mirrored(mirror: number, active: boolean): void {
    this.#addon.mirrored(mirror, active ? 1 : 2);
  }

  forget(mirror: number): void {
    this.#addon.forget(mirror);
  }

  /**
   * Stops the pump and the pool and destroys the engine. A call whose method runs is answered as an unknown outcome,
   * and one whose method was not begun is refused and never begun, so each connection's end finishes and its handles are
   * released to their providers before this returns. A handle a running method was handed is released once every
   * method handed it settled, and one a method answers after the close once it answered: a method that never settles
   * keeps its handles, as when only its connection ends.
   *
   * @implNote The caller may hear an unknown outcome for a refused call too, since the pump sends no more than what it
   * had begun to.
   */
  close(): void {
    if (!this.#open) {
      return;
    }
    this.#open = false;
    clearTimeout(this.#deadline);
    clearInterval(this.#alive);
    this.#actOnTheBatch();
    for (const [call, { description, operation }] of this.#serving) {
      if (this.#running.has(call)) {
        this.#answer(call, description, operation, Status.OutcomeUnknown, undefined);
      } else {
        this.#answer(call, description, operation, Status.Refused, { detail: "the program closed before the call was begun", fix: null });
      }
    }
    this.#addon.close();
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const call of pending) {
      call.reject(new DescribedCallError(call.description.operations[call.operation]!.name, Status.OutcomeUnknown, "the wire closed before the call was answered", null));
    }
  }

  #stage(description: Description, operation: number, part: StagedPart, values: Readonly<Record<string, unknown>>): number {
    const before = this.#staging.buffer;
    this.#staging.reset();
    writeStagedPart(description, operation, part, values, this.#staging, this.#references);
    if (this.#staging.buffer !== before) {
      this.#addon.setStaging(this.#staging.buffer);
    }
    return this.#staging.length;
  }

  readonly #references: StagedReferences = {
    referenceOf: (kind, value, type) => {
      if (kind === "handle") {
        const crossed = this.#handleReference(value);
        return BigInt(crossed ?? this.#adopt(value as object, type ?? ""));
      }
      throw new StagedFormError("", `a ${kind} does not cross from JavaScript yet`);
    },
    objectOf: (kind, reference) => {
      if (kind === "handle") {
        const adopted = [...this.#adoptedByToken.values()].find((candidate) => BigInt(candidate.reference) === reference);
        const object = adopted?.object ?? this.#handleOf(Number(reference));
        this.#handed?.add(object);
        return object;
      }
      throw new StagedFormError("", `a ${kind} does not cross into JavaScript yet`);
    },
  };

  #handleReference(value: unknown): number | undefined {
    for (const [reference, handle] of this.#handles) {
      if (handle === value) {
        return reference;
      }
    }
    return undefined;
  }

  /** Forgets the handles an ended connection answered: the engine released them across with the connection. */
  #forgetHandlesOf(connection: number): void {
    for (const [reference, over] of this.#handleConnections) {
      if (over === connection) {
        this.#handleConnections.delete(reference);
        this.#handles.delete(reference);
      }
    }
  }

  #handleOf(reference: number): WireHandle {
    const known = this.#handles.get(reference);
    if (known !== undefined) {
      return known;
    }
    const handle: WireHandle = Object.freeze({
      reference,
      release: () => {
        this.#handleConnections.delete(reference);
        if (this.#handles.delete(reference)) {
          this.#addon.release(reference);
        }
      },
    });
    this.#handles.set(reference, handle);
    this.#handleConnections.set(reference, this.#readingConnection);
    return handle;
  }

  #adopt(object: object, type: string): number {
    const known = this.#tokenOfObject.get(object);
    if (known !== undefined) {
      return this.#adoptedByToken.get(known)!.reference;
    }
    const token = this.#nextToken++;
    const [reference, generation] = this.#addon.adoptHandle(token, type);
    if (reference < 0) {
      throw new StagedFormError("", `the engine would not adopt a handle, outcome ${-reference}`);
    }
    this.#adoptedByToken.set(token, { object, reference, generation });
    this.#tokenOfObject.set(object, token);
    return reference;
  }

  /** The object a JavaScript consumer calls a mirrored capability through: one method per status operation, each a call; a handle it answers frees itself with `release()`, as a bound definition's does. */
  #mirrorObject(entry: number, capability: string, offered: Uint8Array, connection: number): object | undefined {
    const contract = this.#contracts.get(capability);
    if (contract === undefined) {
      return undefined;
    }
    const methods: Record<string, unknown> = Object.create(null);
    contract.description.operations.forEach((operation, index) => {
      if (operation.returns === DescribedReturn.Status) {
        methods[operation.name] = (inputs: Readonly<Record<string, unknown>> = {}) =>
          offers(offered, index) ? this.#call(entry, contract.description, index, inputs, connection) : Promise.reject(new OperationNotOfferedError(capability, operation.name));
      }
    });
    return Object.freeze(methods);
  }

  /** Whether the engine let go of a mirror's entry, which it answers as a wrong call, not as one that ended. */
  #isGone(target: number): boolean {
    return this.#addon.standIn(target) === null;
  }

  #call(target: number, description: Description, operation: number, inputs: Readonly<Record<string, unknown>>, connection: number): Promise<unknown> {
    if (!this.#open) {
      return Promise.reject(new DescribedCallError(description.operations[operation]!.name, Status.Refused, uncalledReason(EngineOutcome.Ended), null));
    }
    let staged: number;
    try {
      staged = this.#stage(description, operation, "inputs", inputs);
    } catch (error) {
      return Promise.reject(error);
    }
    const call = this.#addon.call(target, operation, staged, withinOn(this.#addon));
    if (call < 0) {
      const name = description.operations[operation]!.name;
      return Promise.reject(new DescribedCallError(name, Status.Refused, uncalledReason(this.#isGone(target) ? EngineOutcome.Ended : -call), null));
    }
    return new Promise((resolve, reject) => this.#pending.set(call, { description, operation, connection, resolve, reject }));
  }

  #dispatch(length: number): void {
    if (length < 0) {
      this.#growRecords(-length);
      return;
    }
    this.#batch = { at: 0, length };
    this.#actOnTheBatch();
  }

  /**
   * Acts on every record of the batch not acted on yet.
   *
   * @implNote A listener that closes the wire from within a batch has the rest acted on by `close`, before the buffer
   * the batch lies in is drained into again.
   */
  #actOnTheBatch(): void {
    const batch = this.#batch;
    let thrown: { error: unknown } | undefined;
    while (batch !== undefined && batch.at + 8 <= batch.length) {
      const { at } = batch;
      const kind = this.#recordView.getUint32(at, true);
      batch.at += this.#recordView.getUint32(at + 4, true);
      const record = new RecordReader(this.#recordBytes, this.#recordView, at + 8, batch.at);
      try {
        if (this.#open || actedOnWhileClosing.has(kind)) {
          this.#act(kind, record);
        }
      } catch (error) {
        thrown ??= { error };
      }
    }
    if (thrown !== undefined) {
      const { error } = thrown;
      setImmediate(() => {
        throw error;
      });
    }
  }

  #growRecords(needed: number): void {
    this.#records = new ArrayBuffer(Math.max(needed, this.#records.byteLength * 2));
    this.#recordBytes = new Uint8Array(this.#records);
    this.#recordView = new DataView(this.#records);
    this.#addon.setRecords(this.#records);
  }

  #act(kind: number, record: RecordReader): void {
    switch (kind) {
      case RecordKind.Answered:
        this.#answered(record);
        return;
      case RecordKind.Serve:
        this.#serve(record);
        return;
      case RecordKind.Release:
        this.#release(record);
        return;
      case RecordKind.Mirror:
        this.#mirror(record);
        return;
      case RecordKind.Withdrawn:
        this.#listener.withdrawn?.(record.id());
        return;
      case RecordKind.LetGo:
        this.#letGo(record.id(), record.id(), record.id());
        return;
      case RecordKind.Ended: {
        const connection = record.id();
        const why = endedWhyOf(record.u32());
        const detail = record.text();
        const exportId = record.id();
        this.#noteEnded(connection);
        this.#addon.ended(connection);
        this.#forgetHandlesOf(connection);
        this.#listener.ended?.(connection, why, detail, exportId);
        return;
      }
      case RecordKind.ProviderIdle:
        this.#idle(record.id());
        return;
      case RecordKind.Deadline:
        this.#arm(record.u32() !== 0, record.i64());
        return;
      case RecordKind.Log: {
        const level = record.u32();
        this.#listener.log?.(level === LogLevel.Info ? "info" : "warning", record.text());
        return;
      }
      case RecordKind.Connected:
        this.#addon.connected(record.id());
        return;
      case RecordKind.Listed:
        this.#listener.listed?.(record.id(), record.u32());
        return;
      case RecordKind.CancelsRan:
        this.#listener.cancelsRan?.(record.id());
        return;
      default:
    }
  }

  #answered(record: RecordReader): void {
    const call = record.id();
    const status = record.u32();
    const pending = this.#pending.get(call);
    if (pending === undefined) {
      return;
    }
    this.#pending.delete(call);
    const name = pending.description.operations[pending.operation]!.name;
    this.#readingConnection = pending.connection;
    try {
      if (status === Status.Ok) {
        for (let held = heldAnswerCount(pending.description, pending.operation); held > 0; held--) {
          record.id();
        }
        const values = readStagedPart(pending.description, pending.operation, "answers", new StagedReader(record.bytes, record.at, record.end), this.#references);
        pending.resolve(answerOf(pending.description, pending.operation, values));
      } else if (status === Status.None) {
        pending.resolve(none);
      } else if (status === Status.Refused && record.at < record.end) {
        const refusal = Object.values(readStagedPart(pending.description, pending.operation, "refusal", new StagedReader(record.bytes, record.at, record.end), this.#references))[0] as
          | { detail?: string | null; fix?: string | null }
          | undefined;
        pending.reject(new DescribedCallError(name, status, refusal?.detail ?? null, refusal?.fix ?? null));
      } else {
        pending.reject(new DescribedCallError(name, status, null, null));
      }
    } catch (error) {
      pending.reject(status === Status.Ok ? unreadableAnswer(name, error) : error);
    }
  }

  #serve(record: RecordReader): void {
    const call = record.id();
    const token = record.id();
    const capability = record.u32();
    const operation = record.u32();
    record.u32();
    record.id();
    const served = this.#providers.get(token)?.capabilities[capability];
    if (served === undefined || !this.#open) {
      this.#answer(call, undefined, 0, Status.Refused, undefined);
      return;
    }
    const name = served.description.operations[operation]?.name ?? "";
    let inputs: Record<string, unknown>;
    const handed = new Set<object>();
    this.#handed = handed;
    try {
      inputs = readStagedPart(served.description, operation, "inputs", new StagedReader(record.bytes, record.at, record.end), this.#references);
    } catch (error) {
      this.#answer(call, served.description, operation, Status.Malformed, { detail: (error as Error).message, fix: null });
      return;
    } finally {
      this.#handed = undefined;
    }
    const method = served.implementation[name];
    if (typeof method !== "function") {
      this.#answer(call, served.description, operation, Status.Refused, { detail: `the provider does not offer ${name}`, fix: null });
      return;
    }
    this.#serving.set(call, { description: served.description, operation });
    const begins = (): unknown => {
      if (!this.#serving.has(call)) {
        return unbegun;
      }
      this.#running.set(call, handed);
      for (const object of handed) {
        this.#holders.set(object, (this.#holders.get(object) ?? 0) + 1);
      }
      return (method as (inputs: unknown) => unknown).call(served.implementation, inputs);
    };
    serving
      .run({ addon: this.#addon, call }, () => Promise.resolve().then(begins))
      .then(
        (answered) => {
          this.#settled(call);
          if (answered === unbegun) {
            return;
          }
          if (!this.#serving.has(call)) {
            this.#releaseLate(served, operation, answered);
            return;
          }
          if (answered === none) {
            this.#answer(call, served.description, operation, Status.None, undefined);
          } else {
            this.#answerOk(call, served.description, operation, answered);
          }
        },
        (error: unknown) => {
          this.#settled(call);
          if (!this.#serving.has(call)) {
            return;
          }
          const described = error instanceof DescribedCallError;
          const status = described ? error.status : Status.Refused;
          this.#answer(call, served.description, operation, status === Status.Ok ? Status.Refused : status, {
            detail: described ? error.detail : thrownText(error),
            fix: described ? error.fix : null,
          });
        },
      );
  }

  #answerOk(call: number, description: Description, operation: number, answered: unknown): void {
    let staged: number;
    try {
      staged = this.#stage(description, operation, "answers", answerValues(description, operation, answered));
    } catch (error) {
      this.#answerLost(call, description, operation, (error as Error).message);
      return;
    }
    this.#serving.delete(call);
    const outcome = this.#addon.answer(call, Status.Ok, staged);
    if (outcome !== EngineOutcome.Done) {
      this.#answerLost(call, description, operation, `the engine did not take it, outcome ${outcome}`);
    }
  }

  /** Answers a call its provider carried out and whose answer does not cross: its caller must not take it for refused. */
  #answerLost(call: number, description: Description, operation: number, why: string): void {
    this.#listener.log?.("warning", `${description.operations[operation]!.name} was carried out for another program and its answer does not cross, so its outcome is unknown there: ${why}`);
    this.#answer(call, description, operation, Status.OutcomeUnknown, undefined);
  }

  /**
   * Answers a SERVE; an answer the engine does not take is answered once more, a refusal with a text of this side's and
   * any other as an unknown outcome, so its caller is never left waiting and its provider can become idle.
   */
  #answer(
    call: number,
    description: Description | undefined,
    operation: number,
    status: number,
    refusal: { detail: string | null; fix: string | null } | undefined,
    retried = false,
  ): void {
    this.#serving.delete(call);
    let staged = 0;
    if (description !== undefined && status === Status.Refused && refusal !== undefined) {
      const parameter = partParameters(description, operation, "refusal")[0];
      try {
        staged = parameter === undefined ? 0 : this.#stage(description, operation, "refusal", { [parameter.name]: refusal });
      } catch {
        staged = parameter === undefined ? 0 : this.#stage(description, operation, "refusal", { [parameter.name]: { detail: "the refusal does not cross", fix: null } });
      }
    }
    if (this.#addon.answer(call, status, staged) !== EngineOutcome.Done && !retried) {
      this.#answer(call, description, operation, status === Status.Refused ? status : Status.OutcomeUnknown, status === Status.Refused ? { detail: "the engine refused the answer", fix: null } : undefined, true);
    }
  }

  #release(record: RecordReader): void {
    const token = record.id();
    record.id();
    const capability = record.u32();
    const operation = record.u32();
    const released = record.id();
    const served = this.#providers.get(token)?.capabilities[capability];
    const adopted = this.#adoptedByToken.get(released);
    const name = served?.description.operations[operation]?.name;
    if (served === undefined || adopted === undefined || name === undefined) {
      return;
    }
    const { object } = adopted;
    if (this.#open) {
      this.#runRelease(served, name, object);
    } else {
      this.#releaseOnceUnheld(served, name, object);
    }
  }

  #runRelease(served: ServedCapability, name: string, object: object): void {
    const release = served.implementation[name];
    if (typeof release !== "function") {
      return;
    }
    try {
      (release as (handle: object) => void).call(served.implementation, object);
    } catch (error) {
      this.#warnOfRelease(`${name} threw: ${thrownText(error)}`);
    }
  }

  /** Logs what a release threw; a log that throws too is let go, since the releases after this one still have to run. */
  #warnOfRelease(text: string): void {
    try {
      this.#listener.log?.("warning", text);
    } catch {}
  }

  /** Releases an object of a closed wire, now or once the last running method it was handed to settled. */
  #releaseOnceUnheld(served: ServedCapability, name: string, object: object): void {
    if (!this.#holders.has(object)) {
      this.#runRelease(served, name, object);
      return;
    }
    const release = (): void => this.#runRelease(served, name, object);
    const waiting = this.#heldReleases.get(object);
    if (waiting === undefined) {
      this.#heldReleases.set(object, [release]);
    } else {
      waiting.push(release);
    }
  }

  /** Lets go of what a method was handed, running each release that waited for it alone. */
  #settled(call: number): void {
    const handed = this.#running.get(call) ?? [];
    this.#running.delete(call);
    for (const object of handed) {
      const left = this.#holders.get(object)! - 1;
      if (left > 0) {
        this.#holders.set(object, left);
        continue;
      }
      this.#holders.delete(object);
      const due = this.#heldReleases.get(object) ?? [];
      this.#heldReleases.delete(object);
      due.forEach((release) => release());
    }
  }

  /** Releases the handles of an answer that came once the wire had closed, which nobody was given. */
  #releaseLate(served: ServedCapability, operation: number, answered: unknown): void {
    const values = answered === none ? {} : answerValues(served.description, operation, answered);
    for (const { name, release } of handleAnswers(served.description, operation)) {
      const object = values[name];
      if (typeof object === "object" && object !== null && this.#handleReference(object) === undefined) {
        this.#releaseOnceUnheld(served, release, object);
      }
    }
  }

  #letGo(token: number, reference: number, generation: number): void {
    const adopted = this.#adoptedByToken.get(token);
    if (adopted !== undefined && adopted.reference === reference && adopted.generation === generation) {
      this.#adoptedByToken.delete(token);
      this.#tokenOfObject.delete(adopted.object);
    }
  }

  #idle(provider: number): void {
    const token = this.#providerIds.get(provider);
    if (token === undefined) {
      return;
    }
    this.#providerIds.delete(provider);
    const served = this.#providers.get(token);
    this.#providers.delete(token);
    served?.idle?.();
  }

  #mirror(record: RecordReader): void {
    const connection = record.id();
    const id = record.id();
    const importName = record.text();
    const identity = record.text();
    const count = record.u32();
    const capabilities: { capability: string; entry: number; implementation: object }[] = [];
    for (let at = 0; at < count; at++) {
      const entry = record.id();
      const capability = record.text();
      const operations = record.u32();
      const offered = record.raw(Math.ceil(operations / 8));
      const implementation = this.#mirrorObject(entry, capability, offered, connection);
      if (implementation !== undefined) {
        capabilities.push({ capability, entry, implementation });
      }
    }
    if (this.#listener.mirror === undefined || capabilities.length === 0) {
      this.mirrored(id, false);
      return;
    }
    this.#listener.mirror({ id, connection, importName, identity, capabilities });
  }

  /**
   * Moves the engine's time once `at` is reached.
   *
   * @implNote A timer counts from when the event loop's turn began, so it can come before `at`; the engine tells a
   * deadline once, so one that came too early is set again here.
   */
  #arm(set: boolean, at: number): void {
    clearTimeout(this.#deadline);
    this.#deadline = undefined;
    if (set && this.#open) {
      this.#deadline = setTimeout(() => {
        this.#deadline = undefined;
        if (this.#module.now() < at) {
          this.#arm(true, at);
        } else if (this.#open) {
          this.#addon.advance();
        }
      }, Math.max(0, at - this.#module.now()));
    }
  }
}

