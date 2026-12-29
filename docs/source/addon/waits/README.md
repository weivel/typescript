A neutral library for the tests of blocking calls, which `scripts/native.ts` builds into `native/test/` with the contract the standard's `weivel-describe` writes from its header. Each blocking operation reads all it was handed, waits at a gate the test opens, and reads it again, so an input that moved, changed or was freed meanwhile is counted.

<!-- generated: source-children -->
- [CMakeLists.txt](../../../../addon/waits/CMakeLists.txt) - its build, the contract's text generated from the header
- [waits.c](../../../../addon/waits/waits.c) - the operations, the gate and the counts
- [waits.h](../../../../addon/waits/waits.h) - the described definition: a read of a struct, a text and numbers, a line opened and heard, a definition told, and what is counted
<!-- end generated -->
