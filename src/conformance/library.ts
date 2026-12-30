import koffi from "koffi";
import { RefusalError, type PluginContext } from "../context/index.js";
import { copyBytesAt } from "../core/memory.js";
import { boundDefinitionOf, OutOfMemoryError, type LibraryDefinition, type LibraryService, type LoadedLibrary } from "../host/index.js";
import { isDefinition } from "../host/libraries.js";
import type { LibraryDeclaration } from "../standard/index.js";
import { refuseUnknownKeys, type Observer } from "./expectations.js";
import { declarationOf, readAnsweredContracts, refusedAt, type GivenDeclaration } from "./given-library.js";
import type { LayerVector } from "./vectors.js";
import { alive, inertEntry, settled, type BuiltPlugin, type DriverWorld } from "./world.js";

type Step =
  | { readonly load: true }
  | { readonly holder: string; readonly get: string }
  | { readonly holder: string; readonly echo: string }
  | { readonly holder: string; readonly call: string; readonly function: string; readonly text: string; readonly keep: true }
  | { readonly holder: string; readonly drop: string }
  | { readonly holder: string; readonly countUnloads: true }
  | { readonly unload: true }
  | { readonly holder: string; readonly releaseHolding: string }
  | { readonly releaseHolder: string }
  | { readonly quarantine: string }
  | { readonly owner: string; readonly registerAwaitingReleases: string }
  | { readonly forgetHolder: string }
  | { readonly readUnloads: true };

interface GivenOwner {
  readonly id: string;
  readonly provides: readonly string[];
}

interface LibraryGiven {
  readonly declaration?: GivenDeclaration;
  readonly owners?: readonly GivenOwner[];
  readonly holders: readonly string[];
  readonly steps: readonly Step[];
}

const stepKeys = [
  "load",
  "get",
  "echo",
  "call",
  "drop",
  "countUnloads",
  "unload",
  "releaseHolding",
  "releaseHolder",
  "quarantine",
  "registerAwaitingReleases",
  "forgetHolder",
  "readUnloads",
] as const;
const stepFields: Readonly<Record<(typeof stepKeys)[number], readonly string[]>> = {
  load: ["load"],
  get: ["holder", "get"],
  echo: ["holder", "echo"],
  call: ["holder", "call", "function", "text", "keep"],
  drop: ["holder", "drop"],
  countUnloads: ["holder", "countUnloads"],
  unload: ["unload"],
  releaseHolding: ["holder", "releaseHolding"],
  releaseHolder: ["releaseHolder"],
  quarantine: ["quarantine"],
  registerAwaitingReleases: ["owner", "registerAwaitingReleases"],
  forgetHolder: ["forgetHolder"],
  readUnloads: ["readUnloads"],
};

/** A host service the driver registers only to set a dispatch going, which a released holder's forget then waits behind. */
const dispatchId = "layer-driver:dispatch";

/** A capability every holder declares and never provides, so the host's verification of it is refused. */
const neverProvided = "never-provided";

/** The head of the echo library's `echo_definition`, as its `test/echo/echo.h` lays it out. */
const echoDefinition = koffi.struct({ size: "uint32_t", context: "void *", echo: "void *", release: "void *", count_unloads: "void *" });
const echoAnswer = koffi.struct({ size: "uint32_t", bytes: "void *", length: "size_t" });
const echoOperation = koffi.proto("int32_t", ["void *", "const void *", "size_t", "void *"]);
const releaseOperation = koffi.proto("void", ["void *", "void *"]);
const countUnloadsOperation = koffi.proto("void", ["void *", "void *"]);

/**
 * Every counter handed to an echo binary, never freed.
 *
 * @implNote The binary writes its counter when it is closed, which for a layer that never closes it is at process
 * exit, so the counter's memory must outlive every run.
 */
const unloadCounters: object[] = [];

function checkGiven(vector: LayerVector): LibraryGiven {
  refuseUnknownKeys(`The vector ${vector.id}'s given`, vector.given, ["declaration", "owners", "holders", "steps"]);
  const given = vector.given as unknown as LibraryGiven;
  given.steps.forEach((step, index) => {
    const where = `The vector ${vector.id}'s step ${index}`;
    const named = stepKeys.filter((key) => key in step);
    if (named.length !== 1) {
      throw new Error(`${where} names ${named.length} actions; a step names exactly one of ${stepKeys.join(", ")}.`);
    }
    refuseUnknownKeys(where, step, stepFields[named[0]!]);
  });
  return given;
}

/** What a run declares when its vector gives no declaration. */
const nothingDeclared: LibraryDeclaration = { importName: "", version: "", release: null, services: [] };

function definitionOperations(definition: LibraryDefinition): Record<string, unknown> {
  return koffi.decode(definition.pointer, echoDefinition) as Record<string, unknown>;
}

class LibraryRun {
  readonly got: boolean[] = [];
  readonly echoed: string[] = [];
  readonly revoked: [string, string][] = [];
  readonly unloads: number[] = [];
  readonly holdingsReleased: [string, string][] = [];
  loaded = false;
  callersMistake = false;
  refusedAt = "";
  readonly #declaration: LibraryDeclaration;
  readonly #contexts = new Map<string, PluginContext>();
  /** Each holder's latest resolved object, by `<holder> <id>`. */
  readonly #resolved = new Map<string, unknown>();
  /** Each definition id's address as the suite read it from the binary itself. */
  readonly #addresses = new Map<string, bigint>();
  /** Every definition a get served, with its id. */
  readonly #servedDefinitions: [string, unknown][] = [];
  readonly #releases = new Map<string, () => void>();
  readonly #kept = new Map<string, Uint8Array>();
  #library: LoadedLibrary | undefined;
  #counter: object | undefined;
  /** How many lines the log and the error sink held when the first step began; only later ones are reported. */
  #reportedFrom: { logs: number; sunk: number } | undefined;

  constructor(
    readonly world: DriverWorld,
    readonly echoLibraryPath: string,
    readonly given: LibraryGiven,
    readonly readsAddresses: boolean,
  ) {
    this.#declaration = given.declaration === undefined ? nothingDeclared : declarationOf(given.declaration);
    const owners = given.owners ?? [];
    world.register([...owners.map((owner) => this.#owner(owner)), ...given.holders.map((holder) => this.#holder(holder))]);
    for (const owner of owners) {
      const context = world.open(owner.id);
      context.events.listen((event) => {
        if (event.kind === "holdings-released") {
          this.holdingsReleased.push([owner.id, event.id]);
        }
      });
      this.#contexts.set(owner.id, context);
    }
    for (const holder of given.holders) {
      const context = world.open(holder);
      context.events.listen((event) => {
        if (event.kind === "revoked") {
          this.revoked.push([holder, event.id]);
          this.#releases.set(`${holder} ${event.id}`, () => event.release());
        }
      });
      this.#contexts.set(holder, context);
    }
  }

  #owner(owner: GivenOwner): BuiltPlugin {
    return {
      manifest: {
        importName: owner.id,
        entry: `${owner.id}.ts`,
        services: { provides: owner.provides.map((id) => ({ id })), consumes: [{ id: dispatchId }] },
        capabilities: { provides: [neverProvided], consumes: [] },
      },
      entry: inertEntry,
    };
  }

  #holder(holder: string): BuiltPlugin {
    const ids = [
      ...this.#declaration.services.map((service) => service.id),
      ...(this.given.owners ?? []).flatMap((owner) => owner.provides),
      dispatchId,
    ].map((id) => ({ id }));
    return {
      manifest: {
        importName: holder,
        entry: `${holder}.ts`,
        services: { consumes: ids },
        capabilities: { provides: [neverProvided], consumes: [] },
      },
      entry: inertEntry,
    };
  }

  /**
   * Runs every step in order, each once the layer has nothing left to run from the one before.
   *
   * @implNote This host's release ends with the forget, so the only place its caller sees a released plugin not yet
   * forgotten is a release made inside a dispatch, whose forget waits behind the events that release queued. A
   * `releaseHolder` whose plugin a later `forgetHolder` names is therefore made inside a dispatch, the steps between
   * them made there too, and the `forgetHolder` is that release's own forget, run once the dispatch ends.
   */
  async runAll(steps: readonly Step[]): Promise<void> {
    this.#reportedFrom = { logs: this.world.logs.length, sunk: this.world.sunk.length };
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index]!;
      const forgetAt = "releaseHolder" in step ? steps.findIndex((later, at) => at > index && "forgetHolder" in later && later.forgetHolder === step.releaseHolder) : -1;
      if ("releaseHolder" in step && forgetAt !== -1) {
        await this.#releaseInsideDispatch(step.releaseHolder, steps.slice(index + 1, forgetAt));
        index = forgetAt;
      } else if ("forgetHolder" in step) {
        throw new Error(`The vector forgets ${step.forgetHolder}, which no earlier step released.`);
      } else {
        await this.#perform(step);
      }
      await settled();
    }
  }

  async #releaseInsideDispatch(plugin: string, between: readonly Step[]): Promise<void> {
    const context = this.#contextOf(plugin);
    let release: Promise<unknown> | undefined;
    let failure: unknown;
    context.services.watch(context.service(dispatchId), (_service, change) => {
      if (change !== "register" || release !== undefined) {
        return;
      }
      release = this.world.host.release(this.world.plugin(plugin));
      try {
        between.forEach((step) => this.#performAtOnce(step));
      } catch (error) {
        failure = error;
      }
    });
    const unregister = alive(this.world.host.registerHostService({ id: dispatchId }, {}));
    await release;
    unregister();
    if (failure !== undefined) {
      throw failure;
    }
  }

  async #perform(step: Step): Promise<void> {
    if ("load" in step || "get" in step || "echo" in step || "call" in step || "drop" in step || "countUnloads" in step || "readUnloads" in step) {
      this.#performAtOnce(step);
    } else {
      await this.#performHostStep(step);
    }
  }

  /** @throws Error for a step that cannot finish in the call that makes it. */
  #performAtOnce(step: Step): void {
    if ("readUnloads" in step) {
      this.#readUnloads();
      return;
    }
    this.#performOnLibrary(step);
  }

  #performOnLibrary(step: Step): void {
    if ("load" in step) {
      this.#load();
    } else if ("get" in step) {
      this.#get(step.holder, step.get);
    } else if ("echo" in step) {
      this.echoed.push(this.#echo(this.#definitionOf(step.holder), step.echo));
    } else if ("call" in step) {
      const service = this.#resolvedOf(step.holder, step.call) as LibraryService;
      this.#kept.set(`${step.holder} ${step.call}`, service[step.function]!(new TextEncoder().encode(step.text)));
    } else if ("drop" in step) {
      this.#kept.delete(`${step.holder} ${step.drop}`);
    } else if ("countUnloads" in step) {
      this.#countUnloads(this.#definitionOf(step.holder));
    } else {
      throw new Error(`The step ${JSON.stringify(step)} cannot be made inside a dispatch.`);
    }
  }

  #readUnloads(): void {
    if (this.#counter === undefined) {
      throw new Error("The vector reads the unload counter before any holder handed it to the binary.");
    }
    this.unloads.push(Number(koffi.decode(this.#counter, "uint64_t") as bigint | number));
  }

  async #performHostStep(step: Step): Promise<void> {
    if ("unload" in step) {
      this.#library?.unload();
    } else if ("releaseHolding" in step) {
      const release = this.#releases.get(`${step.holder} ${step.releaseHolding}`);
      if (release === undefined) {
        throw new Error(`${step.holder} was never told ${step.releaseHolding} was revoked, so it holds nothing to release.`);
      }
      release();
    } else if ("releaseHolder" in step) {
      await this.world.host.release(this.world.plugin(step.releaseHolder));
    } else if ("quarantine" in step) {
      this.#quarantine(step.quarantine);
    } else if ("registerAwaitingReleases" in step) {
      const context = this.#contextOf(step.owner);
      context.services.register(context.service(step.registerAwaitingReleases), { provider: step.owner }, { awaitReleases: true });
    }
  }

  #load(): void {
    try {
      this.#library = alive(this.world.host.loadLibrary(this.#declaration, this.echoLibraryPath));
      this.loaded = true;
    } catch (error) {
      this.refusedAt = refusedAt(error);
      this.callersMistake = !(error instanceof RefusalError || error instanceof OutOfMemoryError);
      return;
    }
    if (this.readsAddresses) {
      this.#readAddresses();
    }
  }

  #readAddresses(): void {
    readAnsweredContracts(this.echoLibraryPath, this.#declaration, this.world.standard, (id, { address }) => {
      this.#addresses.set(id, address);
    });
  }

  #get(holder: string, id: string): void {
    const context = this.#contextOf(holder);
    const object = context.services.get(context.service(id));
    this.got.push(object !== undefined);
    if (object !== undefined) {
      this.#resolved.set(`${holder} ${id}`, object);
      if (this.#declaresDefinition(id)) {
        this.#servedDefinitions.push([id, object]);
      }
    }
  }

  #declaresDefinition(id: string): boolean {
    return this.#declaration.services.some((service) => service.id === id && isDefinition(service));
  }

  #echo(definition: LibraryDefinition, text: string): string {
    const operations = definitionOperations(definition);
    const input = new TextEncoder().encode(text);
    const answer = koffi.alloc(echoAnswer, 1) as object;
    koffi.encode(answer, echoAnswer, { size: koffi.sizeof(echoAnswer), bytes: null, length: 0 });
    try {
      const status = koffi.call(operations.echo, echoOperation, operations.context, input, input.length, answer) as number;
      const { bytes, length } = koffi.decode(answer, echoAnswer) as { bytes: object | null; length: number };
      const answered = bytes === null ? new Uint8Array(0) : copyBytesAt(bytes, Number(length));
      return status === 0 ? new TextDecoder().decode(answered) : `status ${status}`;
    } finally {
      koffi.call(operations.release, releaseOperation, operations.context, answer);
      koffi.free(answer);
    }
  }

  #countUnloads(definition: LibraryDefinition): void {
    const operations = definitionOperations(definition);
    const counter = koffi.alloc("uint64_t", 1) as object;
    koffi.encode(counter, "uint64_t", 0);
    unloadCounters.push(counter);
    koffi.call(operations.count_unloads, countUnloadsOperation, operations.context, counter);
    this.#counter = counter;
  }

  #quarantine(holder: string): void {
    const outcome = alive(this.world.host.verify(this.world.plugin(holder)));
    if (outcome.state !== "quarantined") {
      throw new Error(`The host's verification of ${holder} answered ${outcome.state}, so it was not quarantined.`);
    }
  }

  #definitionOf(holder: string): LibraryDefinition {
    const definition = [...this.#resolved].reverse().map(([key, object]) => (key.startsWith(`${holder} `) ? boundDefinitionOf(object) : undefined)).find((bound) => bound !== undefined);
    if (definition === undefined) {
      throw new Error(`${holder} resolved no definition.`);
    }
    return definition as LibraryDefinition;
  }

  #resolvedOf(holder: string, id: string): unknown {
    const object = this.#resolved.get(`${holder} ${id}`);
    if (object === undefined) {
      throw new Error(`${holder} never resolved ${id}.`);
    }
    return object;
  }

  #contextOf(holder: string): PluginContext {
    const context = this.#contexts.get(holder);
    if (context === undefined) {
      throw new Error(`A step names a holder the vector does not give: ${holder}.`);
    }
    return context;
  }

  #sameObject(): boolean {
    return (
      this.#servedDefinitions.length > 0 &&
      this.#servedDefinitions.every(([id, object]) => koffi.address(boundDefinitionOf(object)?.pointer ?? null) === this.#addresses.get(id))
    );
  }

  observers(): Record<string, Observer> {
    return {
      loaded: () => this.loaded,
      callersMistake: () => this.callersMistake,
      refusedAt: () => this.refusedAt,
      got: () => [...this.got],
      sameObject: () => this.#sameObject(),
      echoed: () => [...this.echoed],
      revoked: () => [...this.revoked].sort(([holderA, idA], [holderB, idB]) => holderA.localeCompare(holderB) || idA.localeCompare(idB)),
      unloads: () => [...this.unloads],
      holdingsReleased: () => [...this.holdingsReleased],
      reported: () => [
        ...this.world.logs.slice(this.#reportedFrom?.logs ?? 0).map((entry) => `${entry.source} ${entry.level} ${entry.message}`),
        ...this.world.sunk.slice(this.#reportedFrom?.sunk ?? 0).map((error) => (error instanceof Error ? error.message : String(error))),
      ],
    };
  }
}

/**
 * Loads the vector's declaration through the host with the echo library beside it, drives its steps in order, and
 * answers what the run shows.
 *
 * @throws Error when the driver was given no echo library.
 */
export async function driveLibrary(vector: LayerVector, world: DriverWorld, echoLibraryPath: string | undefined): Promise<Record<string, Observer>> {
  if (echoLibraryPath === undefined) {
    throw new Error(`The vector ${vector.id} loads the standard's echo library, and the driver was given no echoLibraryPath.`);
  }
  const given = checkGiven(vector);
  const run = new LibraryRun(world, echoLibraryPath, given, "sameObject" in vector.then);
  await run.runAll(given.steps);
  return run.observers();
}
