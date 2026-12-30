import type { Logger } from "../context/index.js";
import { HostJoinWhy } from "../standard/index.js";
import type { ConnectAnswer } from "./wire/addon.js";
import { EndedWhy, EngineOutcome } from "./wire/records.js";
import type { Wire } from "./wire/wire.js";
import type { Mirrors } from "./mirrors.js";
import type { PlannedImport } from "./model.js";
import { OrderedFailures } from "./ordered-failures.js";
import { surface } from "./surface.js";

/** The provider's name for a join, a 64-bit number as the binding read it. */
export type JoinId = number | bigint;

/** An import of the run and how far it is. */
export interface CrossingImport {
  /** Undefined for an import of the plan. */
  readonly id: JoinId | undefined;
  readonly endpoint: string;
  connection: number | undefined;
  listed: boolean;
  /** Whether it was listed and every mirror of it settled while its connection lived. */
  stood: boolean;
  standingTold: boolean;
  /** Why it is over; `why` is a HostJoinWhy, and undefined for one the run gave up. */
  end: { readonly why: HostJoinWhy | undefined; readonly detail: string } | undefined;
}

/** What the wire said of a connection whose connect has not answered yet. */
interface EarlyRecord {
  listed: boolean;
  end: { readonly why: EndedWhy; readonly detail: string } | undefined;
}

export function whyOfAConnect(outcome: number): HostJoinWhy {
  switch (outcome) {
    case EngineOutcome.NotTrusted:
      return HostJoinWhy.OtherUser;
    case EngineOutcome.Refused:
      return HostJoinWhy.TooLate;
    case EngineOutcome.OutOfMemory:
      return HostJoinWhy.NoResources;
    default:
      return HostJoinWhy.NoEndpoint;
  }
}

export function whyOfAnEnd(why: EndedWhy): HostJoinWhy {
  switch (why) {
    case EndedWhy.Handshake:
      return HostJoinWhy.NotTrusted;
    case EndedWhy.Version:
      return HostJoinWhy.OtherVersion;
    case EndedWhy.Deadline:
      return HostJoinWhy.TooLate;
    case EndedWhy.Closed:
      return HostJoinWhy.Closed;
    case EndedWhy.Memory:
      return HostJoinWhy.NoResources;
    default:
      return HostJoinWhy.Broken;
  }
}

/** Whether an end is one side's own, by its choice or its death, of which nothing is said. */
export function endsInSilence(why: EndedWhy): boolean {
  return why === EndedWhy.Host || why === EndedWhy.Closed;
}

export function saidDetail(detail: string): string {
  return detail === "" ? "no detail" : detail;
}

/**
 * The imports of a run, the plan's and those a tick answered: each connected away from the loop, its records noted by
 * whichever comes first, the record or the answer of the connect that made the connection.
 */
export class Imports {
  readonly #wire: Wire;
  readonly #mirrors: Mirrors;
  readonly #log: Logger;
  readonly #changed: () => void;
  readonly #imports = new Set<CrossingImport>();
  readonly #early = new Map<number, EarlyRecord>();
  readonly #connecting = new Set<Promise<void>>();
  readonly #plannedFailures: OrderedFailures;

  constructor(wire: Wire, mirrors: Mirrors, log: Logger, changed: () => void) {
    this.#wire = wire;
    this.#mirrors = mirrors;
    this.#log = log;
    this.#changed = changed;
    this.#plannedFailures = new OrderedFailures((failure) => log.error(failure));
  }

  get all(): readonly CrossingImport[] {
    return [...this.#imports];
  }

  /** Begins to connect to where the plan says, logging a failure once every import before it connected or failed. */
  connectPlanned({ endpoint, secret }: PlannedImport): void {
    const tell = this.#plannedFailures.begin();
    if (endpoint === null || endpoint === undefined) {
      tell("The import from (no endpoint) could not connect: no endpoint was given");
    } else if (!this.#connect(endpoint, secret ?? new Uint8Array(0), undefined, tell)) {
      tell(`The import from ${endpoint} could not connect: this program had no memory or no thread for it`);
    }
    secret?.fill(0);
  }

  /** Begins to connect a join; false, nothing of it kept, when there was no memory or no thread for it. */
  connect(endpoint: string, secret: Uint8Array, id: JoinId): boolean {
    return this.#connect(endpoint, secret, id, (failure) => {
      if (failure !== undefined) {
        this.#log.info(failure);
      }
    });
  }

  /** `tell` is told how the connect ended, a failure or undefined, unless this answers false. */
  #connect(endpoint: string, secret: Uint8Array, id: JoinId | undefined, tell: (failure: string | undefined) => void): boolean {
    const answering = this.#wire.connect(endpoint, secret);
    if (answering === undefined) {
      return false;
    }
    const made: CrossingImport = { id, endpoint, connection: undefined, listed: false, stood: false, standingTold: false, end: undefined };
    this.#imports.add(made);
    const connecting = answering.then((answer) => tell(this.#answered(made, answer))).catch(surface);
    this.#connecting.add(connecting);
    void connecting.then(() => {
      this.#connecting.delete(connecting);
      this.#changed();
    });
    return true;
  }

  /** Gives up every connect that waits, and settles once each has answered. */
  async stopConnecting(): Promise<void> {
    this.#wire.stopConnecting();
    await Promise.all(this.#connecting);
  }

  /** Notes what a connect answered, and answers what to say of one that failed. */
  #answered(made: CrossingImport, answer: ConnectAnswer): string | undefined {
    if (answer.outcome !== EngineOutcome.Done) {
      return this.#failed(made, answer);
    }
    const early = this.#early.get(answer.connection);
    this.#early.delete(answer.connection);
    made.connection = answer.connection;
    made.listed = early?.listed ?? false;
    this.noteStanding();
    if (early?.end !== undefined) {
      this.#ends(made, early.end.why, early.end.detail);
    }
    return undefined;
  }

  #failed(made: CrossingImport, { outcome, detail }: ConnectAnswer): string | undefined {
    const isGivenUp = outcome === EngineOutcome.Ended;
    made.end = { why: isGivenUp ? undefined : whyOfAConnect(outcome), detail };
    return isGivenUp ? undefined : `The import from ${made.endpoint} could not connect: ${saidDetail(detail)}`;
  }

  /** The level is the plan's import's: a provider is told of its join's end and decides what that means. */
  #say(made: CrossingImport, level: "error" | "warn", line: string): void {
    this.#log[made.id === undefined ? level : "info"](line);
  }

  #on(connection: number): CrossingImport | undefined {
    return this.all.find((candidate) => candidate.connection === connection);
  }

  #earlyOf(connection: number): EarlyRecord {
    const early = this.#early.get(connection) ?? { listed: false, end: undefined };
    this.#early.set(connection, early);
    return early;
  }

  listed(connection: number): void {
    (this.#on(connection) ?? this.#earlyOf(connection)).listed = true;
    this.noteStanding();
    this.#changed();
  }

  ended(connection: number, why: EndedWhy, detail: string): void {
    const made = this.#on(connection);
    if (made === undefined) {
      this.#earlyOf(connection).end = { why, detail };
    } else {
      this.#ends(made, why, detail);
    }
  }

  #ends(made: CrossingImport, why: EndedWhy, detail: string): void {
    made.end = { why: whyOfAnEnd(why), detail };
    this.#changed();
    if (why === EndedWhy.Handshake || why === EndedWhy.Version) {
      this.#say(made, "error", `The import from ${made.endpoint} was refused: ${saidDetail(detail)}`);
    } else if (!endsInSilence(why)) {
      this.#say(made, "warn", `The import from ${made.endpoint} ended: ${saidDetail(detail)}`);
    }
  }

  /** Notes each import that stands now, asked whenever a list was read or a mirror settled. */
  noteStanding(): void {
    for (const made of this.#imports) {
      if (made.listed && made.end === undefined && this.#mirrors.haveSettled(made.connection!)) {
        made.stood = true;
      }
    }
  }

  get haveSettled(): boolean {
    return this.all.every((made) => made.end !== undefined || made.stood);
  }

  get haveEnded(): boolean {
    return this.all.every((made) => made.end !== undefined);
  }

  /** Whether an ended import's mirrors left as well. */
  isGone(made: CrossingImport): boolean {
    return made.end !== undefined && (made.connection === undefined || this.#mirrors.areGone(made.connection));
  }

  /** Forgets an import that is gone, and its mirrors. */
  drop(made: CrossingImport): void {
    this.#imports.delete(made);
    if (made.connection !== undefined) {
      this.#mirrors.drop(made.connection);
    }
  }

  endEvery(): void {
    for (const { connection, end } of this.#imports) {
      if (connection !== undefined && end === undefined) {
        this.#wire.end(connection);
      }
    }
  }
}
