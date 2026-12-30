/** Throws a failure of the caller's own code where the runtime hears it, never into what had called that code. */
export function surface(error: unknown): void {
  setImmediate(() => {
    throw error;
  });
}
