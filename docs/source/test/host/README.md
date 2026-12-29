Tests of the `host` module against the real core, the standard and their test libraries.

<!-- generated: source-children -->
- [activation-step.test.ts](../../../../test/host/activation-step.test.ts) - activation as one step of a dispatch, a refused plan, and what an outcome carries
- [contract.test.ts](../../../../test/host/contract.test.ts) - registration, verification and release as the core's contract states them
- [definitions.test.ts](../../../../test/host/definitions.test.ts) - a definition service registered without a description, when its binary closes, and a registration awaiting releases
- [description-arena.test.ts](../../../../test/host/description-arena.test.ts) - the memory of a call koffi makes, zeroed though koffi does not promise it
- [description-bind.test.ts](../../../../test/host/description-bind.test.ts) - binding a description, and every way a changed description refuses the load
- [description-blocking.test.ts](../../../../test/host/description-blocking.test.ts) - an operation marked blocking running on the worker thread with the event loop free
- [description-carried-lifetime.test.ts](../../../../test/host/description-carried-lifetime.test.ts) - a definition an answer carried, once that answer is released
- [description-counted-null.test.ts](../../../../test/host/description-counted-null.test.ts) - a counted array, texts or bytes its provider answered as NULL
- [description-cycle.test.ts](../../../../test/host/description-cycle.test.ts) - a struct pointing at itself, or through a cycle, in either order
- [description-definitions.test.ts](../../../../test/host/description-definitions.test.ts) - a definition an answer carries, and one a host got some other way
- [description-described-definition.test.ts](../../../../test/host/description-described-definition.test.ts) - a definition described by the description beside it
- [description-enums.test.ts](../../../../test/host/description-enums.test.ts) - the enums a bound definition and a published contract answer, by the names their headers spell
- [description-handed-in.test.ts](../../../../test/host/description-handed-in.test.ts) - a definition handed in as an input: called back, answered, and freed with its handle or its refusal
- [description-held-handles.test.ts](../../../../test/host/description-held-handles.test.ts) - a handle released or unloaded while a blocking call that was handed it runs or waits for a worker
- [description-limits.test.ts](../../../../test/host/description-limits.test.ts) - the depth limit, reached on any stack
- [description-made-definitions.test.ts](../../../../test/host/description-made-definitions.test.ts) - a definition handed in where there is a pool: told from every thread, thrown from, released or unloaded while told, called too late, also once unloaded, and lent again
- [description-pool.test.ts](../../../../test/host/description-pool.test.ts) - a blocking operation on the standard's pool, answering while libuv's pool is busy, its close, and what is freed and built once
- [description-pooled-calls.test.ts](../../../../test/host/description-pooled-calls.test.ts) - blocking calls that take structs, texts, counted numbers and handles on the pool: all at once, their memory and lines kept until they return
- [description-refused-calls.test.ts](../../../../test/host/description-refused-calls.test.ts) - a blocking call koffi's full queue refuses giving back all it held, and a release that throws holding up no other, and one counting as a call while it runs
- [description-unload.test.ts](../../../../test/host/description-unload.test.ts) - unloading a library while a blocking call runs in it
- [description.test.ts](../../../../test/host/description.test.ts) - a described definition loaded through the host and called
- [host.test.ts](../../../../test/host/host.test.ts) - registration, plugins the standard discovers, and activation in the core's order
- [libraries.test.ts](../../../../test/host/libraries.test.ts) - a library loaded as host services
- [lifecycle.test.ts](../../../../test/host/lifecycle.test.ts) - activate, deactivate, release, quarantine and destroy in order
- [listers.ts](../../../../test/host/listers.ts) - a described service built in memory, answering its items as NULL beside a count, and what it released
- [plugin-services.test.ts](../../../../test/host/plugin-services.test.ts) - a service the host offers one plugin
- [records.test.ts](../../../../test/host/records.test.ts) - the host's record of a plugin, and a plugin's context
- [surface.test.ts](../../../../test/host/surface.test.ts) - what the host hands its caller, and the core's public surface
- [without-standard.test.ts](../../../../test/host/without-standard.test.ts) - a host created without the standard loads no standard library
- [world.ts](../../../../test/host/world.ts) - the test libraries' paths and the plugins the tests generate
<!-- end generated -->
