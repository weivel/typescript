import type { Logger } from "../context/index.js";
import { messageOf } from "../host/activation-failure.js";
import type { Contract } from "../core/index.js";
import { DescribedCallError, none, revisionOf, type BoundDefinition, type Host, type LoadedLibrary } from "../host/index.js";
import type { StandardServiceIds } from "../standard/index.js";
import { alive } from "./alive.js";

/** A plugin's scope once opened: its definitions offered to it alone, until `release` withdraws them and frees it. */
export interface OpenedScope {
  /** Each definition it answers, by id, at the revision its provider was built with. */
  readonly offers: readonly Contract[];
  release(): void;
}

/** Why the provider refused a plugin's scope, so the plugin is not activated. */
export interface RefusedScope {
  readonly refused: string;
}

const noScope: OpenedScope = { offers: [], release() {} };

/**
 * A weivel_standard_scope_service as the bound `open` answers it: a NULL id null, and a NULL definition left out, its
 * definition bound through its description only when it is read.
 */
interface ScopeServiceAnswer {
  readonly id?: string | null;
  readonly definition?: BoundDefinition;
}

/** A weivel_standard_scope as the bound `open` answers it: a NULL definition is left out. */
type ScopeAnswer = Partial<Record<ScopeMember, BoundDefinition>> & { readonly services?: readonly ScopeServiceAnswer[]; release?(): void };

type ScopeMember = "config" | "secrets" | "paths" | "log";

const scopeMembers: readonly ScopeMember[] = ["config", "secrets", "paths", "log"];

/** A definition the program offers a plugin, under the id it is offered by. */
interface ScopeOffer {
  readonly id: string;
  readonly definition: BoundDefinition;
}

/** @throws Error for a definition whose description states no revision, which nothing built with it can be judged by. */
function stated(id: string, revision: number): number {
  if (revision === 0) {
    throw new Error(`its scope answers ${id} with a description that states no revision`);
  }
  return revision;
}

/**
 * Runs every withdrawal, then frees the scope, each whatever became of the one before.
 *
 * @throws the first failure, or an AggregateError of every failure when more than one failed.
 */
function releaseFully(withdrawals: (() => void)[], answer: ScopeAnswer): void {
  const failures: unknown[] = [];
  for (const withdraw of withdrawals.splice(0)) {
    try {
      withdraw();
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    answer.release?.();
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, "The scope could not be released fully.");
  }
}

/** The detail a refused scope carries: the provider's own, or what went wrong when it gave none. */
function refusalDetail(error: unknown): string {
  return error instanceof DescribedCallError && error.detail !== null ? error.detail : messageOf(error);
}

/** The scopes a run's plugins are given, from whichever loaded library serves `weivel.scope`, or none. */
export class PluginScopes {
  readonly #host: Host;
  readonly #ids: StandardServiceIds;
  readonly #log: Logger;
  readonly #revisionOf: (definition: BoundDefinition) => number;
  #provider: BoundDefinition | undefined;

  /** @param revisionOfDefinition the revision a definition's provider was built with, as its description states it. */
  constructor(host: Host, ids: StandardServiceIds, log: Logger, revisionOfDefinition: (definition: BoundDefinition) => number = revisionOf) {
    this.#host = host;
    this.#ids = ids;
    this.#log = log;
    this.#revisionOf = revisionOfDefinition;
  }

  /** Asks every scope of the first of `libraries` that serves a described `weivel.scope`. */
  askOf(libraries: readonly LoadedLibrary[]): void {
    this.#provider = libraries.map((library) => library.described.get(this.#ids.scope)).find((bound) => bound !== undefined);
  }

  /**
   * Opens the scope of the plugin whose manifest the plan names `manifest` and offers each definition it answers to
   * that plugin alone, under the standard's id for it, and then each further service it lists under that service's
   * own id, bound through its description once the standard's check alone passed it; with no provider, it offers
   * nothing. A scope refused, or one whose definitions cannot be offered, answers why; one offered in part has every
   * offer withdrawn and is freed again before it answers.
   *
   * @param providedElsewhere the ids the manifests of the run's other plugins provide, under which it may offer nothing.
   */
  async open(plugin: bigint, manifest: string, providedElsewhere: ReadonlySet<string> = new Set()): Promise<OpenedScope | RefusedScope> {
    if (this.#provider === undefined) {
      return noScope;
    }
    let answer: ScopeAnswer | typeof none;
    try {
      answer = (await this.#provider.open!({ manifest_path: manifest })) as ScopeAnswer | typeof none;
    } catch (error) {
      return { refused: refusalDetail(error) };
    }
    if (answer === none) {
      return noScope;
    }
    try {
      return this.#offer(plugin, answer, providedElsewhere);
    } catch (error) {
      return { refused: `its scope could not be offered: ${messageOf(error)}` };
    }
  }

  /** @throws the error that stopped an offer, after the scope was released; a failing release is logged, not thrown. */
  #offer(plugin: bigint, answer: ScopeAnswer, providedElsewhere: ReadonlySet<string>): OpenedScope {
    const withdrawals: (() => void)[] = [];
    const offers: Contract[] = [];
    try {
      const further = this.#furtherOffers(answer.services ?? [], providedElsewhere);
      for (const offer of [...this.#standardOffers(answer), ...further]) {
        offers.push({ id: offer.id, revision: stated(offer.id, this.#revisionOf(offer.definition)) });
        withdrawals.push(alive(this.#host.registerPluginService(plugin, { id: offer.id }, offer.definition)));
      }
    } catch (error) {
      try {
        releaseFully(withdrawals, answer);
      } catch (releaseError) {
        this.#log.error(`A scope that could not be offered could not be released either: ${messageOf(releaseError)}`, releaseError);
      }
      throw error;
    }
    return { offers, release: () => releaseFully(withdrawals, answer) };
  }

  #standardOffers(answer: ScopeAnswer): ScopeOffer[] {
    return scopeMembers.flatMap((member) => {
      const definition = answer[member];
      return definition === undefined ? [] : [{ id: this.#ids[member], definition }];
    });
  }

  /**
   * Every further service of the scope, judged and bound before anything is offered.
   *
   * @implNote An id given twice and one a loaded library declares are each refused by the host as it is offered, so
   * neither is judged twice here.
   * @throws Error for a service the program refuses, or whose description is missing or refused by the check.
   */
  #furtherOffers(services: readonly ScopeServiceAnswer[], providedElsewhere: ReadonlySet<string>): ScopeOffer[] {
    return services.map((service) => {
      const id = this.#offerableId(service.id);
      if (providedElsewhere.has(id)) {
        throw new Error(`a further service is under ${id}, which another plugin provides`);
      }
      const definition = service.definition;
      if (definition === undefined) {
        throw new Error(`its further service ${id} has no definition`);
      }
      return { id, definition };
    });
  }

  /** @throws Error for a NULL or empty id, or one of the standard's own. */
  #offerableId(id: string | null | undefined): string {
    if (id === null || id === undefined || id === "") {
      throw new Error("a further service has no id");
    }
    if (Object.values(this.#ids).includes(id)) {
      throw new Error(`a further service is under ${id}, one of the standard's own ids`);
    }
    return id;
  }
}
