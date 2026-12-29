A library of this repository's own whose unloading never returns, for the test of the program's end at its bound. `scripts/native.ts` builds it into `native/test/lasting/` beside its declaration.

<!-- generated: source-children -->
- [CMakeLists.txt](../../../../../test/library/lasting/CMakeLists.txt) - the library's build, which needs neither the core nor the standard
- [lasting.c](../../../../../test/library/lasting/lasting.c) - one function that answers nothing, and an end that says so on standard error and stays
- [library.json](../../../../../test/library/lasting/library.json) - its declaration
<!-- end generated -->
