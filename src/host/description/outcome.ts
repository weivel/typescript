import { Status } from "../../core/constants.js";

/** What a described operation resolves with when it answered WEIVEL_STATUS_NONE: neither an answer nor a refusal. */
export const none: unique symbol = Symbol("weivel.none");

const statusNames: Readonly<Record<number, string>> = {
  [Status.Malformed]: "malformed",
  [Status.Refused]: "refused",
  [Status.OutOfMemory]: "out of memory",
  [Status.OutcomeUnknown]: "that its outcome is unknown",
};

/**
 * A described operation that answered a status other than OK or NONE: `status` is the weivel_status it returned, and
 * `detail` and `fix` the refusal's texts, which only a REFUSED status carries. A refused call did nothing and may be
 * made again. One whose status is OUTCOME_UNKNOWN may have been carried out and nobody can say: it left for another
 * program and no usable answer came back, or a library answered what this binding cannot read. A caller asks before it
 * does the work again; its `detail` is this side's own, when it has one.
 */
export class DescribedCallError extends Error {
  readonly operation: string;
  readonly status: number;
  readonly detail: string | null;
  readonly fix: string | null;

  constructor(operation: string, status: number, detail: string | null, fix: string | null) {
    const name = statusNames[status] ?? `status ${status}`;
    super(detail === null ? `${operation} answered ${name}.` : `${operation} answered ${name}: ${detail}${fix === null ? "" : ` (${fix})`}`);
    this.name = "DescribedCallError";
    this.operation = operation;
    this.status = status;
    this.detail = detail;
    this.fix = fix;
  }
}

/** What a call failed with whose provider ran and answered what cannot be read, `error` saying why. */
export function unreadableAnswer(operation: string, error: unknown): DescribedCallError {
  const why = error instanceof Error ? error.message : String(error);
  return new DescribedCallError(operation, Status.OutcomeUnknown, `the answer could not be read: ${why}`, null);
}

/**
 * A call of an operation the definition's provider does not offer, the struct its library answered ending before it or
 * holding NULL there: the caller's mistake, refused before anything is called.
 */
export class OperationNotOfferedError extends Error {
  readonly operation: string;

  constructor(definition: string, operation: string) {
    super(`${definition}'s provider does not offer ${operation}: the struct its library answered ends before it, or holds NULL there.`);
    this.name = "OperationNotOfferedError";
    this.operation = operation;
  }
}
