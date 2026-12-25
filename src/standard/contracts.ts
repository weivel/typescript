import type { Status } from "../core/constants.js";
import { textForC } from "../core/text.js";
import { encodeLibrary, readContractEntries, type LibraryDeclaration, type ReadContract, type StandardAnswer } from "./answers.js";
import type { StandardFunctions } from "./declarations.js";

/** Runs one call of the standard with an empty refusal, answering its status and what it refused. */
export type RefusingCall = (call: (refusal: object) => Status) => StandardAnswer<undefined>;

/**
 * The contracts of one text, as the standard read them. Its reader releases it once, after which nothing it answered
 * may be read.
 */
export class StandardContracts {
  readonly #functions: StandardFunctions;
  readonly #refusing: RefusingCall;
  #set: object | undefined;

  constructor(functions: StandardFunctions, refusing: RefusingCall, set: object) {
    this.#functions = functions;
    this.#refusing = refusing;
    this.#set = set;
  }

  #held(): object {
    if (this.#set === undefined) {
      throw new Error("The contracts of this text have been released.");
    }
    return this.#set;
  }

  /** Every contract, in the order of the text. */
  all(): ReadContract[] {
    const count = [0];
    const first = this.#functions.weivel_standard_contracts_all(this.#held(), count) as object | null;
    return readContractEntries(first, Number(count[0]));
  }

  /** The contract `id` names, or undefined when the text holds none. */
  named(id: string): ReadContract | undefined {
    const entry = this.#functions.weivel_standard_contract_named(this.#held(), textForC(id)) as object | null;
    return readContractEntries(entry, 1)[0];
  }

  /** Whether `declaration` and the text say the same, as weivel_standard_library_check answers it. */
  check(declaration: LibraryDeclaration): StandardAnswer<undefined> {
    const set = this.#held();
    const encoded = encodeLibrary(declaration);
    return this.#refusing((refusal) => this.#functions.weivel_standard_library_check(encoded, set, refusal) as Status);
  }

  /**
   * Whether each definition a library answered is the one its text describes, as
   * weivel_standard_library_check_tables answers it.
   *
   * @param definitions for each of the declaration's services, in their order, what its function answered; null for a
   * NULL answer and for a service of bytes functions.
   */
  checkDefinitions(declaration: LibraryDeclaration, definitions: readonly (object | null)[]): StandardAnswer<undefined> {
    const set = this.#held();
    const encoded = encodeLibrary(declaration);
    return this.#refusing(
      (refusal) => this.#functions.weivel_standard_library_check_tables(encoded, set, definitions, definitions.length, refusal) as Status,
    );
  }

  /** Lets go of the contracts; a later call does nothing. */
  release(): void {
    const set = this.#set;
    this.#set = undefined;
    if (set !== undefined) {
      this.#functions.weivel_standard_contracts_release(set);
    }
  }
}
