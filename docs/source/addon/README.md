The Node-API addon's C glue, which holds no wire code: it reaches the standard's engine, pump and pool through the tables the standard answers, and `scripts/native.ts` builds it with CMake. What it does is in [wire.md](../../modules/program.md#calls-between-programs).

<!-- generated: source-children -->
- [CMakeLists.txt](../../../addon/CMakeLists.txt) - the addon's build: Node-API from the lockfile's `node-api-headers`, the standard's and the core's headers for the tables' types, and on Windows an import library from its def file
- [bounded_end.c](../../../addon/bounded_end.c) - the thread that counts the time of the process's end and the one that says why, whatever the program's own does
- [bounded_end.h](../../../addon/bounded_end.h) - the calls that start and tell them: hearing terminate signals, bounding the end, what holds it, and the run's code
- [call_memory.c](../../../addon/call_memory.c) - the memory of one call on a pool: blocks cut from chunks that never move, and freed at once
- [call_memory.h](../../../addon/call_memory.h) - its calls, and who frees a memory whose environment ended before its call
- [delay_load_hook.c](../../../addon/delay_load_hook.c) - Windows only: resolves the addon's Node-API imports against whichever executable loaded it
- [detached.c](../../../addon/detached.c) - starts a thread nobody joins, and keeps the addon loaded for it
- [detached.h](../../../addon/detached.h) - the declarations of both
- [heard_definitions.c](../../../addon/heard_definitions.c) - the definitions JavaScript hands to C: a call on the loop's thread answered at once, one from another thread once the loop comes to it, each REFUSED from the environment's end on
- [heard_definitions.h](../../../addon/heard_definitions.h) - the one call that makes them for an environment
- [lasting/](lasting/) - a library for the tests whose unloading never returns, kept here as this is where the repository's C lies
- [locks.h](../../../addon/locks.h) - the platform's lock, condition and thread ids by one name each
- [process_end.c](../../../addon/process_end.c) - what each platform does for the bounded end: the terminate signals beside Node, the awake clock, the last write, and the process ended where it stands
- [process_end.h](../../../addon/process_end.h) - what the bounded end asks of a platform, the same for each
- [waits/](waits/) - the tests' library, which reads all it is handed before and after a gate and calls what it is handed from every thread
- [weivel_addon.c](../../../addon/weivel_addon.c) - the glue: a wire per `open`, each engine call one crossing, the loop woken to drain, runs and transports' ends on the standard's pool
<!-- end generated -->
