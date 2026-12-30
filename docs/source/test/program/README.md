Tests of the host program, in process and as a child process, and the helpers that bundle, run and stop a child on each platform.

<!-- generated: source-children -->
- [abandoned-calls-worker.ts](../../../../test/program/abandoned-calls-worker.ts) - the worker of that test, which makes one blocking call and is terminated inside it
- [abandoned-calls.test.ts](../../../../test/program/abandoned-calls.test.ts) - a call whose worker was terminated reads its inputs to its end and leaves none of them behind
- [abandoned-calls.ts](../../../../test/program/abandoned-calls.ts) - the program of that test, which ends worker after worker and prints what the library counted and the memory held
- [b2-peer.ts](../../../../test/program/b2-peer.ts) - the peer of the 10.7 test, a program whose provider calls back into the program calling it
- [busy-endpoint.ts](../../../../test/program/busy-endpoint.ts) - a listener that takes nobody more, at which a connect waits
- [child.ts](../../../../test/program/child.ts) - a relocated bundle of the program, a child run of it, its stop request, and killing every child left
- [closed-wire.test.ts](../../../../test/program/closed-wire.test.ts) - wires and pools closed in the middle of calls: every call settles, and no wire and no thread is left
- [closing-rounds.ts](../../../../test/program/closing-rounds.ts) - the rounds of that test, a program for Node and Bun that closes at random moments and prints what is left
- [console-relay.ts](../../../../test/program/console-relay.ts) - on Windows, a child run in a console of its own that is sent CTRL_BREAK_EVENT
- [ending.test.ts](../../../../test/program/ending.test.ts) - the end of the bundled command line at its bound: a plugin that never leaves, holds the thread, leaves a timer and a socket open, or wrote more than the pipe holds, and a library of the plan whose unloading never returns
- [events.test.ts](../../../../test/program/events.test.ts) - the run's events: offered typed to a plugin declaring any, closed, forgotten, and the wake against a due tick
- [held-handles.test.ts](../../../../test/program/held-handles.test.ts) - a process ending while blocking calls hold handles: at its bound, and by itself once they returned
- [held-reels.ts](../../../../test/program/held-reels.ts) - the program of that test, which destroys its host under the calls and prints what the library counted
- [imports.test.ts](../../../../test/program/imports.test.ts) - each reason of the wire told as the join's own, and a dropped import leaving nothing of itself
- [in-process.test.ts](../../../../test/program/in-process.test.ts) - `startHost`: the running host, its services and its stop; what it names while it waits, and the log a plugin is given
- [joining-world.ts](../../../../test/program/joining-world.ts) - the joining tests' provider, watching plugin, exporting programs and endpoints
- [joining.test.ts](../../../../test/program/joining.test.ts) - joins of a serving run: taken, told, refused and ended, beside events, ticks, a throwing log and a stop at each point
- [process-tree.ts](../../../../test/program/process-tree.ts) - a process and every process descended from it
- [program.test.ts](../../../../test/program/program.test.ts) - the host program's start, serve run and command line
- [provider.test.ts](../../../../test/program/provider.test.ts) - the provider's tick, its joins read from a C struct with one copy of each secret, and `joined` as the kit's `stub-host` records it
- [run-log.test.ts](../../../../test/program/run-log.test.ts) - the run's log: each line handed on, its methods taken off it, and what the caller's throws surfaced or held
- [scopes.test.ts](../../../../test/program/scopes.test.ts) - a plugin's scope that cannot be offered in full, and one answering further services
- [staged-vectors.test.ts](../../../../test/program/staged-vectors.test.ts) - the staged form's writer and reader held to the kit's staged vectors on the probe contracts
- [stop-request.test.ts](../../../../test/program/stop-request.test.ts) - a run's wait for its next tick, its stop request or a wake
- [told-worker.test.ts](../../../../test/program/told-worker.test.ts) - what C is answered that calls a definition a terminated worker handed in, from the pool and from a thread of its own
- [told-worker.ts](../../../../test/program/told-worker.ts) - the program of that test, which terminates its workers and says how their calls ended
- [wire-worker.ts](../../../../test/program/wire-worker.ts) - a worker holding two open wires, and connects that wait when told to, which the teardown tests terminate without closing
- [wire.test.ts](../../../../test/program/wire.test.ts) - two JavaScript programs over the wire: an empty part, an answer that does not stage, a close with calls waiting, a u32 out of range, a listener that throws; an engine or an addon of another version refused; a connect given up, one without a thread, and what a connect copied freed; a mirror's surface held to a bound definition's, and a handle it answered released once; a JavaScript consumer of the kit's `serve-probe` peer, a C exporter in another program, through every operation of the probe, a refusal and the peer killed; every kind the probe holds, left out, empty and full, read through a mirror and through a bound C definition of one provider, each handed to the other
- [worker-only.ts](../../../../test/program/worker-only.ts) - a process whose main thread never loads the addon, ending the workers that alone loaded it
- [world.ts](../../../../test/program/world.ts) - the kit's `stub-host`, a host vector laid out, run and judged, and its bound
- [written-host.ts](../../../../test/program/written-host.ts) - a `weivel.host` written as a C struct whose `tick` answers what a test gives it
<!-- end generated -->
