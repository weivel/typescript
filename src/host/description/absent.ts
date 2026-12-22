import { DescribedKind } from "./layout.js";

/** Whether a member of `kind` carries a count beside it, 0 of them being all a NULL may stand for. */
export function isCounted(kind: number): boolean {
  return kind === DescribedKind.Texts || kind === DescribedKind.Bytes || kind === DescribedKind.Array;
}

/**
 * What NULL reads as where `kind` stands, through a bound definition and through a mirror alike: null for a text, empty
 * for a counted kind, and undefined, which `setMember` leaves out of its struct, for a pointer, a handle or a
 * definition. Each is taken as an input again, so an answer read through one is handed to the other as it is.
 */
export function absentValue(kind: number): unknown {
  switch (kind) {
    case DescribedKind.Text:
      return null;
    case DescribedKind.Texts:
    case DescribedKind.Array:
      return [];
    case DescribedKind.Bytes:
      return new Uint8Array(0);
    default:
      return undefined;
  }
}

/** Gives the struct `into` a member it read, one read as undefined left out. */
export function setMember(into: Record<string, unknown>, name: string, value: unknown): void {
  if (value !== undefined) {
    into[name] = value;
  }
}

/** One answer parameter as it was read. */
export interface ReadAnswer {
  readonly name: string;
  readonly kind: number;
  readonly value: unknown;
}

/** A parameter's own answer has no struct to be left out of, so NULL is null there; a tree of kind NONE stays undefined. */
function standingAlone(answer: ReadAnswer): unknown {
  return answer.kind === DescribedKind.Value ? answer.value : answer.value ?? null;
}

/** What a call resolves with: one answer parameter as its value, several keyed by name, none as undefined. */
export function resolvedAnswer(answers: readonly ReadAnswer[]): unknown {
  if (answers.length === 1) {
    return standingAlone(answers[0]!);
  }
  return answers.length === 0 ? undefined : Object.fromEntries(answers.map((answer) => [answer.name, standingAlone(answer)]));
}
