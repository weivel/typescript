/**
 * Runs every step, each whatever became of the one before.
 *
 * @throws the first failure, or an AggregateError of every failure, saying `message`, when more than one failed.
 */
export function runEach(steps: Iterable<() => void>, message: string): void {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, message);
  }
}
