The benchmark gates. The same-language pair is judged under Node alone, as [building.md](../../../building.md) explains.

<!-- generated: source-children -->
- [benchmarks.test.ts](../../../../test/benchmarks/benchmarks.test.ts) - every benchmark judged against the kit's budget, and each gate proven to fail on a slowed path
- [engine-provider.ts](../../../../test/benchmarks/engine-provider.ts) - the provider's half of the `engine-call` row, run in a Node process of its own
- [engine.test.ts](../../../../test/benchmarks/engine.test.ts) - the `engine-call` row, reported and held to the kit's bound once it carries one
<!-- end generated -->
