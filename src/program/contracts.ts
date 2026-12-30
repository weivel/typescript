import koffi from "koffi";
import type { Logger, PublishedContract } from "../context/index.js";
import type { LoadedLibrary } from "../host/index.js";
import { EngineOutcome } from "./wire/records.js";
import type { Wire } from "./wire/wire.js";

interface WaitingContract {
  readonly capability: string;
  readonly contract: PublishedContract;
}

/**
 * The contracts the run's libraries publish, handed to the wire: an export serves, and an import mirrors, only a
 * capability whose contract it took. One lost to memory waits to be handed in again; one refused is not.
 */
export class Contracts {
  readonly #wire: Wire;
  readonly #log: Logger;
  #waiting: WaitingContract[];

  constructor(wire: Wire, libraries: readonly LoadedLibrary[], log: Logger) {
    this.#wire = wire;
    this.#log = log;
    this.#waiting = libraries.flatMap((library) => [...library.contracts].map(([capability, contract]) => ({ capability, contract })));
  }

  /** Hands in every contract that waits, answering whether none waits any more. */
  handIn(): boolean {
    const handedIn = this.#waiting;
    this.#waiting = [];
    const refused = handedIn.flatMap((waiting) => {
      const outcome = this.#outcomeOf(waiting);
      if (outcome === EngineOutcome.OutOfMemory) {
        this.#waiting.push(waiting);
      }
      return outcome === EngineOutcome.Done ? [] : [`${waiting.capability} cannot cross: the wire refuses its contract${outcome === EngineOutcome.OutOfMemory ? ", out of memory" : ""}`];
    });
    refused.forEach((line) => this.#log.warn(line));
    return this.#waiting.length === 0;
  }

  /** @implNote Two libraries may publish one capability, of which the first is taken. */
  #outcomeOf({ capability, contract: { description, pointer } }: WaitingContract): number {
    if (this.#wire.hasContract(capability) || description === undefined || pointer === undefined) {
      return EngineOutcome.Done;
    }
    return this.#wire.contract(capability, description, koffi.address(pointer));
  }
}
