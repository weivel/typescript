A C library of the tests' own, built by `scripts/native.ts` beside the siblings' fixtures: a player loads reels, and its blocking operations wait at a gate the test shuts and opens, a reel in their hands. A released reel is marked instead of freed, so a call that meets one is counted.

<!-- generated: source-children -->
- [CMakeLists.txt](../../../../test/library/CMakeLists.txt) - the build of `weivel_test_reels`
- [reels.c](../../../../test/library/reels.c) - the player, its gate, its counts and the text of its contract
- [reels.h](../../../../test/library/reels.h) - what the library offers and what it counts
- [reels.ts](../../../../test/library/reels.ts) - its declaration, its player as TypeScript binds it, and `Reels`, the gate and the counts of one test
<!-- end generated -->
