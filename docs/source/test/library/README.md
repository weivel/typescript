The libraries the tests load that are not the kit's: `lasting`, whose unloading never returns, and the standard's reels library, which `scripts/native.ts` builds from its pin, as the tests drive it: a player loads reels, and its blocking operations wait at a gate the test shuts and opens, a reel in their hands. A released reel is marked instead of freed, so a call that meets one is counted.

<!-- generated: source-children -->
- [lasting/](lasting/) - a library of the plan whose unloading never returns, in C
- [reels.ts](../../../../test/library/reels.ts) - its declaration, its player as TypeScript binds it, and `Reels`, the gate and the counts of one test
<!-- end generated -->
