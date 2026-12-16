The Node-API addon's C glue, which holds no wire code: it reaches the standard's engine, pump and pool through the tables the standard answers, and `scripts/native.ts` builds it with CMake. What it does is in [wire.md](../../modules/program.md#calls-between-programs).

<!-- generated: source-children -->
- [CMakeLists.txt](../../../addon/CMakeLists.txt) - the addon's build: Node-API from the lockfile's `node-api-headers`, the standard's and the core's headers for the tables' types, and on Windows an import library from its def file
- [delay_load_hook.c](../../../addon/delay_load_hook.c) - Windows only: resolves the addon's Node-API imports against whichever executable loaded it
- [weivel_addon.c](../../../addon/weivel_addon.c) - the glue: a wire per `open`, each engine call one crossing, the loop woken to drain, runs and transports' ends on the standard's pool
<!-- end generated -->
