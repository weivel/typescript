# The `benchmarks` module

How this package samples the rows of the core's `docs/contract/benchmarks.md` that reach libraries; the gates and
their budgets are the conformance kit's `docs/benchmarks.md`, read from its `benchmarks/typescript.txt`. The code is in
[src/benchmarks/](../source/src/benchmarks/README.md).

- The definition row of the `library-call` benchmark samples in shorter rounds than the same-language pair: 100000
  warm-up calls, then 201 rounds of 200 calls per path, against the pair's 2000000 warm-up calls and 301 rounds of
  10000. Each path is handed the struct's address itself and reads its operations out of it once, before the timed
  loop.
- The `described-call` benchmark times the standard's `described` mirror's `reflect`, a sample holding a text and a
  counted array of three texts, through the bound object a consumer resolved, over the same operation through a bare
  koffi binding of the fixture's structs declared by hand in the benchmark, the one file that declares them. Both
  release the answer and the refusal after every call; the hand path keeps one answer and one refusal block across
  calls. It samples as the `library-call` rows do, with the echo library's bytes call in the same rounds for its time
  beside theirs, and the bound method's promise is not awaited in the timed loop.
- The `blocking-call` benchmark times the described walker's `wait`, a blocking operation, through the bound object, over
  the same `wait` run on koffi's worker through a bare koffi binding, each call awaited before the next: 2000 warm-up
  calls, then 201 rounds of 50 calls per path, judged by the kit's `blocking-call` row. Both paths make the way to
  another thread and back, whose time the machine sets, so a slow machine slows both and the ratio is the binding's.
- Every file of this module's tests runs by itself, after every other test file has ended (`vitest.config.ts`): beside
  other files the generic binding slows more than the bare path does, and two identical bare paths stay equal, so no
  measure of the run's noise would tell that from slow code.
- The `engine-call` row times the standard's probe `scalars` called by a JavaScript consumer through the wire on a
  JavaScript provider in another Node process, both through the addon and the pump, as the kit times its engine rows:
  5 repetitions of 2,000 timed calls after 200 to warm up, the fastest repetition's median. It is over the kit's C to C
  reading of the same call in the same run, the kit program's `call` mode on its own `serve-engine`, which times
  exactly as its `engine-round-trip-64`; the row is reported on every platform and judged once the kit's file carries
  its line.
