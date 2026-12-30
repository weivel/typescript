import { messageOf } from "../host/activation-failure.js";
import type { Logger } from "../context/index.js";
import { HostJoinState, HostJoinWhy } from "../standard/index.js";
import type { Crossing } from "./crossing.js";
import type { CrossingImport } from "./imports.js";
import type { HostJoin, HostJoined } from "./model.js";
import type { HostProvider } from "./provider.js";
import type { StopRequest } from "./stop-request.js";

/** The lengths of a secret the wire takes, WEIVEL_STANDARD_WIRE_SECRET_MINIMUM and _LIMIT. */
const shortestSecret = 32;
const longestSecret = 256;

const noResources = "this program had no memory or no thread for it";

/** The run's calls between programs, opened by its first join when its plan opened none. */
export interface JoinedCrossing {
  readonly opened: Crossing | undefined;
  /** @throws Error when they cannot be opened. */
  open(): Crossing;
}

/** What makes a join malformed, said after its name, or undefined. */
function faultOf(join: HostJoin, isTaken: boolean): string | undefined {
  if (BigInt(join.id) === 0n) {
    return ", which is no id";
  }
  if (isTaken) {
    return ", whose id is taken";
  }
  if (join.endpoint === undefined || join.endpoint === null) {
    return " without an endpoint";
  }
  const length = join.secret?.length ?? 0;
  return length < shortestSecret || length > longestSecret ? " without a secret of a length the wire takes" : undefined;
}

/**
 * The joins of a serving run: those a tick answered checked and taken, and the provider told how far each is, never
 * during another call of it and never once a stop was requested.
 */
export class Joins {
  readonly #provider: HostProvider;
  readonly #crossing: JoinedCrossing;
  readonly #stop: StopRequest;
  readonly #log: Logger;

  constructor(provider: HostProvider, crossing: JoinedCrossing, stop: StopRequest, log: Logger) {
    this.#provider = provider;
    this.#crossing = crossing;
    this.#stop = stop;
    this.#log = log;
  }

  /**
   * Takes what a tick answered, telling of each, and answers whether anything was told. Each secret is wiped however
   * this ends.
   *
   * @throws Error for a malformed join, none of the answer connected, and what `joined` refuses with.
   */
  async take(joins: readonly HostJoin[]): Promise<boolean> {
    try {
      this.#refuseMalformed(joins);
      for (const join of joins) {
        if (this.#stop.requested) {
          break;
        }
        await this.#take(join);
      }
      return joins.length > 0;
    } finally {
      joins.forEach((join) => join.secret?.fill(0));
    }
  }

  #refuseMalformed(joins: readonly HostJoin[]): void {
    if (joins.length > 0 && !this.#provider.hearsJoins) {
      throw new Error("tick answered joins, but the provider has no `joined` to be told of them");
    }
    const taken = new Set((this.#crossing.opened?.imports.all ?? []).flatMap(({ id }) => (id === undefined ? [] : [BigInt(id)])));
    for (const join of joins) {
      const fault = faultOf(join, taken.has(BigInt(join.id)));
      if (fault !== undefined) {
        throw new Error(`tick answered the join ${join.id}${fault}`);
      }
      taken.add(BigInt(join.id));
    }
  }

  async #take(join: HostJoin): Promise<void> {
    const failure = this.#failureOfOpening(join);
    await this.#tell(
      failure === undefined
        ? { id: join.id, state: HostJoinState.Connecting }
        : { id: join.id, state: HostJoinState.NotOpened, why: HostJoinWhy.NoResources, detail: failure },
    );
  }

  /** Begins to connect to where a join says; why it could not, or undefined. */
  #failureOfOpening(join: HostJoin): string | undefined {
    let crossing: Crossing;
    try {
      crossing = this.#crossing.open();
    } catch (error) {
      this.#log.error(`The calls between programs could not be opened for a join: ${messageOf(error)}`, error);
      return messageOf(error);
    }
    return crossing.contracts.handIn() && crossing.imports.connect(join.endpoint!, join.secret!, join.id) ? undefined : noResources;
  }

  async #tell(change: HostJoined): Promise<void> {
    if (!this.#stop.requested) {
      await this.#provider.joined(change);
    }
  }

  /** Tells every state that waits to be told, and answers whether there was one. @throws what `joined` refuses with. */
  async tell(): Promise<boolean> {
    let told = false;
    for (const made of this.#crossing.opened?.imports.all ?? []) {
      const change = this.#untoldChangeOf(made);
      if (change !== undefined) {
        await this.#tell(change);
        told = true;
      }
    }
    return told;
  }

  /** The state a join reached and was not told, noted as told. */
  #untoldChangeOf(made: CrossingImport): HostJoined | undefined {
    const { imports, mirrors } = this.#crossing.opened!;
    if (made.id === undefined) {
      return undefined;
    }
    if (made.end !== undefined) {
      if (!imports.isGone(made)) {
        return undefined;
      }
      imports.drop(made);
      return { id: made.id, state: HostJoinState.Ended, why: made.end.why, was_listed: made.stood ? 1 : 0, detail: made.end.detail };
    }
    if (!made.stood || made.standingTold) {
      return undefined;
    }
    made.standingTold = true;
    return { id: made.id, state: HostJoinState.Listed, capabilities: mirrors.capabilitiesOf(made.connection!) };
  }
}
