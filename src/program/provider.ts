import { DescribedCallError, none, offersOperation, type BoundDefinition, type LoadedLibrary } from "../host/index.js";
import { messageOf } from "../host/activation-failure.js";
import type { ActionEnding, HostJoin, HostJoined, HostNext, HostOutcome, HostPlan } from "./model.js";

/**
 * A text a plugin or the program wrote, with each NUL written out, so a C text carries it whole.
 *
 * @implNote An action's or an activation's failure quotes what JavaScript threw, which may hold a NUL.
 */
export function textForC(text: string): string {
  return text.replaceAll("\u0000", "\\0");
}

interface AnsweredNext {
  readonly has_next: number;
  readonly next: number | bigint;
  /** Absent from a provider compiled before it. */
  readonly joins?: readonly HostJoin[];
}

/**
 * The host library's `weivel.host`, bound by its description: each method calls the operation of that name, and
 * rejects with the DescribedCallError of an answer other than OK.
 */
export class HostProvider {
  readonly #bound: BoundDefinition;

  private constructor(bound: BoundDefinition) {
    this.#bound = bound;
  }

  /** @throws Error when the library serves no definition under `id`. */
  static of(library: LoadedLibrary, id: string): HostProvider {
    const bound = library.described.get(id);
    if (bound === undefined) {
      throw new Error(`The host library ${library.declaration.importName} serves no ${id}.`);
    }
    return new HostProvider(bound);
  }

  async start(programArguments: readonly string[]): Promise<HostPlan> {
    return (await this.#call("start", { arguments: programArguments })) as HostPlan;
  }

  async started(outcomes: readonly HostOutcome[]): Promise<void> {
    await this.#call("started", { outcomes });
  }

  /** Whether it can be told of joins, so may answer any. */
  get hearsJoins(): boolean {
    return offersOperation(this.#bound, "joined");
  }

  async joined(change: HostJoined): Promise<void> {
    const { why = 0, was_listed = 0, detail = "", capabilities = [] } = change;
    await this.#call("joined", { change: { id: change.id, state: change.state, why, was_listed, detail: detail === "" ? null : textForC(detail), capabilities } });
  }

  /** @throws Error for a `has_next` other than 0 or 1, a malformed answer that ends the run. */
  async tick(now: number): Promise<HostNext> {
    const answered = (await this.#call("tick", { now })) as AnsweredNext;
    if (answered.has_next !== 0 && answered.has_next !== 1) {
      answered.joins?.forEach((join) => join.secret?.fill(0));
      throw new Error(`tick answered has_next ${answered.has_next}, which is neither 0 nor 1`);
    }
    return { at: answered.has_next === 1 ? Number(answered.next) : undefined, joins: answered.joins ?? [] };
  }

  /**
   * Tells how the action ended; a result no value tree holds is told as a failure saying so.
   *
   * @implNote The binding refuses such a result with a TypeError before anything reaches C, so `finished` is still
   * called exactly once.
   */
  async finished(ending: ActionEnding): Promise<void> {
    if ("failure" in ending) {
      await this.#call("finished", { failure: textForC(ending.failure) });
      return;
    }
    try {
      await this.#call("finished", { result: ending.result === undefined ? none : ending.result });
    } catch (error) {
      if (error instanceof DescribedCallError) {
        throw error;
      }
      await this.#call("finished", { failure: textForC(`the action answered what no value tree holds: ${messageOf(error)}`) });
    }
  }

  /** The code the program exits with. */
  async stop(): Promise<number> {
    return Number(await this.#call("stop", {}));
  }

  #call(operation: string, input: Readonly<Record<string, unknown>>): Promise<unknown> {
    return this.#bound[operation]!(input);
  }
}
