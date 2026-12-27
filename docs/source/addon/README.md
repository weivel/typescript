The Node-API addon's C glue, which holds no wire code: it reaches the standard's engine, pump and pool through the tables the standard answers, and `scripts/native.ts` builds it with CMake. What it does is in [wire.md](../../modules/program.md#calls-between-programs).

<!-- generated: source-children -->
- [CMakeLists.txt](../../../addon/CMakeLists.txt) - the addon's build: Node-API from the lockfile's `node-api-headers`, the standard's and the core's headers for the tables' types, and on Windows an import library from its def file
- [bounded_end.c](../../../addon/bounded_end.c), [bounded_end.h](../../../addon/bounded_end.h) - the thread that counts the time of the process's end and the one that says why, whatever the program's own does
- [delay_load_hook.c](../../../addon/delay_load_hook.c) - Windows only: resolves the addon's Node-API imports against whichever executable loaded it
- [detached.c](../../../addon/detached.c), [detached.h](../../../addon/detached.h) - work on a thread nobody joins, and the addon kept loaded for it
- [process_end.c](../../../addon/process_end.c), [process_end.h](../../../addon/process_end.h) - what each platform does for it: the terminate signals beside Node, the awake clock, the last write, and the process ended where it stands
- [weivel_addon.c](../../../addon/weivel_addon.c) - the glue: a wire per `open`, each engine call one crossing, the loop woken to drain, runs and transports' ends on the standard's pool
<!-- end generated -->
