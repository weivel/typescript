import { descriptionPointerOf, type Description } from "./reader.js";

/** Answers a call of a made definition: the operation's index in its description, and one value per parameter. */
export type DefinitionHearer = (operation: number, parameters: readonly unknown[]) => number;

/**
 * A C definition whose every function has JavaScript hear it, whichever thread calls it, and answers REFUSED while nobody
 * hears it and once the environment that made it has ended.
 */
export interface MadeDefinition {
  /** The struct holding its functions, until `free`. */
  readonly struct: object;
  /** Has `hearer` hear every call made from now on, and no call made before. */
  hearBy(hearer: DefinitionHearer | undefined): void;
  /** Refuses every call still waiting to be heard and every later one, and frees it unless a thread is still inside. */
  free(): void;
}

/**
 * The definitions made of one description, each heard by one holder after another, so whoever calls one too late still
 * reaches functions of the same shape.
 *
 * @implNote Nothing tells when a thread that called one has left its code, not even that its call was answered, so none
 * is freed before the library that may call them is closed. Reusing them bounds their number by how many were held at once.
 */
export class ReusedDefinitions {
  readonly #made: MadeDefinition[] = [];
  readonly #free: MadeDefinition[] = [];

  constructor(readonly make: () => MadeDefinition) {}

  take(hearer: DefinitionHearer): MadeDefinition {
    const definition = this.#free.pop() ?? this.#makeAnother();
    definition.hearBy(hearer);
    return definition;
  }

  #makeAnother(): MadeDefinition {
    const definition = this.make();
    this.#made.push(definition);
    return definition;
  }

  /** Ends the hearing of `definition`, which its provider was lent no longer or has released. */
  giveBack(definition: MadeDefinition): void {
    definition.hearBy(undefined);
    this.#free.push(definition);
  }

  freeAll(): void {
    this.#free.length = 0;
    this.#made.splice(0).forEach((definition) => definition.free());
  }
}

/** The made definitions of every description one library, or one answer, holds. */
export class DefinitionStock {
  readonly #byDescription = new Map<Description, ReusedDefinitions>();

  constructor(readonly make: (description: object) => MadeDefinition) {}

  /** Those of `description`; undefined for one that was read from no struct. */
  of(description: Description): ReusedDefinitions | undefined {
    const pointer = descriptionPointerOf(description);
    if (pointer === undefined) {
      return undefined;
    }
    let definitions = this.#byDescription.get(description);
    if (definitions === undefined) {
      definitions = new ReusedDefinitions(() => this.make(pointer));
      this.#byDescription.set(description, definitions);
    }
    return definitions;
  }

  freeAll(): void {
    this.#byDescription.forEach((definitions) => definitions.freeAll());
    this.#byDescription.clear();
  }
}
