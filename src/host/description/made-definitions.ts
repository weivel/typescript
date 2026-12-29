import { contentOf, descriptionPointerOf, type Description } from "./reader.js";

/** Answers a call of a made definition: the operation's index in its description, and one value per parameter. */
export type DefinitionHearer = (operation: number, parameters: readonly unknown[]) => number;

/**
 * A C definition whose every function has JavaScript hear it, whichever thread calls it. It answers REFUSED while nobody
 * hears it and once the environment that made it has ended, and lives as long as the process.
 */
export interface MadeDefinition {
  /** The struct holding its functions. */
  readonly struct: object;
  /** Has `hearer` hear every call made from now on, and refuses at once those that wait for the hearer before. */
  hearBy(hearer: DefinitionHearer | undefined): void;
}

/** The definitions of one description, each heard by one holder after another. */
export class ReusedDefinitions {
  readonly #free: MadeDefinition[] = [];

  constructor(readonly make: () => MadeDefinition) {}

  take(hearer: DefinitionHearer): MadeDefinition {
    const definition = this.#free.pop() ?? this.make();
    definition.hearBy(hearer);
    return definition;
  }

  /** Ends the hearing of `definition`, which its provider was lent no longer or has released. */
  giveBack(definition: MadeDefinition): void {
    definition.hearBy(undefined);
    this.#free.push(definition);
  }
}

/**
 * The definitions made for what is handed to one library, by what their descriptions say, so whoever calls one too late
 * reaches functions of the same shape and of the same library.
 *
 * @implNote None is ever freed, since nothing tells when the last thread has left one, not even that its call was
 * answered. Using them again bounds their number by how many the library was lent at once.
 */
export class DefinitionStock {
  readonly #byContent = new Map<string, ReusedDefinitions>();

  constructor(readonly make: (description: object) => MadeDefinition) {}

  /** Those of `description`; undefined for one that was read from no struct. */
  of(description: Description): ReusedDefinitions | undefined {
    const pointer = descriptionPointerOf(description);
    if (pointer === undefined) {
      return undefined;
    }
    const content = contentOf(description);
    let definitions = this.#byContent.get(content);
    if (definitions === undefined) {
      definitions = new ReusedDefinitions(() => this.make(pointer));
      this.#byContent.set(content, definitions);
    }
    return definitions;
  }
}
