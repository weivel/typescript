The `program` module: the host program, which runs a library serving the standard's `weivel.host` from `start` to `stop`, in process (`startHost`, `runHost`) or as the `weivel-host` command. What a run does, step by step, is in [program.md](../../../modules/program.md).

<!-- generated: source-children -->
- [alive.ts](../../../../src/program/alive.ts) - the answer of a call on the run's host, which the run destroys only once it has ended
- [bin.ts](../../../../src/program/bin.ts) - the `weivel-host` command, exiting with `main`'s code
- [changes.ts](../../../../src/program/changes.ts) - `Changes`: what waits for a change between programs looking again, and the serving run woken
- [compatibility.ts](../../../../src/program/compatibility.ts) - what a plugin is offered compared with what it was built with, and the optional services withheld from it
- [contracts.ts](../../../../src/program/contracts.ts) - `Contracts`: the libraries' contracts handed to the wire, one lost to memory again later
- [crossing.ts](../../../../src/program/crossing.ts) - `Crossing`: a run's calls between programs, its exports listened at, the plan's imports connected, and its end in order
- [ending.ts](../../../../src/program/ending.ts) - `BoundedEnd`: the command line's process ended once its run took too long to leave, by its own thread or, when a plugin holds that, by a worker
- [events.ts](../../../../src/program/events.ts) - `RunEvents`: the run's one event bus, each plugin's own `weivel.events` offered to it alone
- [imports.ts](../../../../src/program/imports.ts) - `Imports`: the plan's imports and the joins, each connected away from the loop, how far it is and why it ended
- [index.ts](../../../../src/program/index.ts) - the module's exports
- [joins.ts](../../../../src/program/joins.ts) - `Joins`: the joins a tick answered checked and taken, and the provider told how far each is
- [libraries.ts](../../../../src/program/libraries.ts) - loading the host library and every library of the plan from the `library.json` beside it
- [main.ts](../../../../src/program/main.ts) - the command line: its arguments, and the signals each platform stops a run with
- [mirrors.ts](../../../../src/program/mirrors.ts) - `Mirrors`: a mirror plugin for each provider another program lists, from its activation to its release
- [model.ts](../../../../src/program/model.ts) - a run's options, the running host, and the planned libraries and plugins
- [ordered-failures.ts](../../../../src/program/ordered-failures.ts) - `OrderedFailures`: what failed of several attempts, said in the order they were begun
- [plugins.ts](../../../../src/program/plugins.ts) - `PluginRun`: each plugin of the plan registered, scoped and activated alone, in order, and released on the way out
- [provider.ts](../../../../src/program/provider.ts) - `HostProvider`: the host library's `weivel.host` bound by its description
- [run-log.ts](../../../../src/program/run-log.ts) - `RunLog`: the caller's log, whose own failures surface and stop nothing the run was doing
- [run.ts](../../../../src/program/run.ts) - `startHost` and `runHost`: one run from `start` through ticks or an action to `stop`
- [scopes.ts](../../../../src/program/scopes.ts) - opening a plugin's scope and offering it alone the definitions and further services the scope answers
- [stop-request.ts](../../../../src/program/stop-request.ts) - a run's stop request, read from an abort signal, and the wait for the next tick or a wake
- [surface.ts](../../../../src/program/surface.ts) - a failure of the caller's own code thrown where the runtime hears it
- [wake.ts](../../../../src/program/wake.ts) - `Wake`: what wakes a serving run, kept until the run reads it
<!-- end generated -->
