The standard's reels library, which `scripts/native.ts` builds from its pin, as the tests drive it: a player loads reels, and its blocking operations wait at a gate the test shuts and opens, a reel in their hands. A released reel is marked instead of freed, so a call that meets one is counted. Beside it the binding's own waits library, from `addon/waits/`.

<!-- generated: source-children -->
- [reels.ts](../../../../test/library/reels.ts) - its declaration, its player as TypeScript binds it, and `Reels`, the gate and the counts of one test
- [waits.ts](../../../../test/library/waits.ts) - its declaration, its desk as TypeScript binds it, inputs of every kind, and `Waits`, the gate and the counts of one test
<!-- end generated -->
