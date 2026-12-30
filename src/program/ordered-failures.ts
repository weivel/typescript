interface Attempt {
  isOver: boolean;
  failure: string | undefined;
}

/** What failed of several attempts, said in the order they were begun, however they end. */
export class OrderedFailures {
  readonly #say: (failure: string) => void;
  readonly #unsaid: Attempt[] = [];

  constructor(say: (failure: string) => void) {
    this.#say = say;
  }

  /** Begins an attempt, answering what is to be told its end: its failure, or undefined for none. */
  begin(): (failure: string | undefined) => void {
    const attempt: Attempt = { isOver: false, failure: undefined };
    this.#unsaid.push(attempt);
    return (failure) => {
      attempt.isOver = true;
      attempt.failure = failure;
      this.#sayThoseInTurn();
    };
  }

  #sayThoseInTurn(): void {
    while (this.#unsaid[0]?.isOver === true) {
      const { failure } = this.#unsaid.shift()!;
      if (failure !== undefined) {
        this.#say(failure);
      }
    }
  }
}
