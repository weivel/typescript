A neutral library for the tests of blocking calls, which `scripts/native.ts` builds into `native/test/` with the contract the standard's `weivel-describe` writes from its header. Some of its operations read all they were handed, wait at a gate the test opens, and read it again, so an input that moved, changed or was freed meanwhile is counted. The others call the definition they were handed, during their call and after it, from whichever thread.

<!-- generated: source-children -->
- [CMakeLists.txt](../../../../addon/waits/CMakeLists.txt) - its build, the contract's text generated from the header
- [waits.c](../../../../addon/waits/waits.c) - the operations, the gate and the counts
- [waits.h](../../../../addon/waits/waits.h) - the described definition: a read of a struct, a text and numbers, a line opened and heard, a definition told, kept and rung, and what is counted
<!-- end generated -->
