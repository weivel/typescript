# The `program` module: the host program

How this package reads the core's `docs/contract/program.md`, and how to run the host program. The code is in
[src/program/](../source/src/program/README.md).

`program` runs any C library serving the standard's `weivel.host` (`weivel/host.h`): `runHost(options)` answers a
promise of the exit code, and `node dist/program/bin.js <host library> <arguments...>` (the package's `weivel-host`)
is the same run from a command line, SIGINT and SIGTERM, or SIGINT and SIGBREAK on Windows, its stop request.
`startHost(options)` is the same run hosted by a process that goes on doing its own work: it answers a `RunningHost`
once `started` has been told, or once the run ended before that, whose `service(plugin, id)` answers the object the
plugin of that `importName` itself registered under `id` and still has registered, whose `stop()` requests the stop
and answers the exit code, every call the same one, and whose `ended` settles with that code however the run ends;
`runHost` is `startHost` waiting for `ended`. The
library's declaration is the `library.json` beside its binary. The program loads it, asks `start` for the plan, loads
the plan's libraries and activates its plugins one at a time in the plan's order, each entry's export `default`
unless `entryExport` names another, tells `started`, then ticks in a SERVE run or calls the named action in an
ACTION run and tells `finished`, releases every plugin, then its scope, then forgets its events, destroys the event
bus, and calls `stop` last, exiting with its code. It withholds `weivel.host`, `weivel.scope` and `weivel.events` of
every library it loads from every plugin, and a withheld id is not the library's, so the program may offer it. Immediately before
each activation it opens the plugin's scope from the first loaded library serving a described `weivel.scope`, the
host library first, and offers that plugin alone each definition the scope answers under the standard's ids
(`weivel.config`, `weivel.secrets`, `weivel.paths`, `weivel.log`), bound by its description, and then each further
service the scope lists, when its provider wrote the list, under that service's own id, bound through the description
beside it once `weivel_standard_description_check` alone passed it (a definition made for one plugin has no
`answered_by` to call); with no such library it offers nothing, and a refused scope tells the plugin as `refused`,
never activated. It reads the
clock and passes it in; every other decision is the library's. A plugin that cannot be registered, its manifest
unreadable or refused, is told as `refused` with why; an activation that throws, as `failed` with the reason its
quarantine carries. Once `start` answered OK, whatever ends the run early, a refusal or a library that will not load,
is logged and `stop` is still called. A tick answering a `has_next` other than 0 or 1 is malformed and ends the run
the same way.

The run holds one event bus of the standard's (`weivel/event_bus.h`), made once the plan's libraries are loaded, each
queue holding the plan's `event_queue_capacity`, 0 the standard's default; a capacity the bus refuses ends the run as
a malformed answer does. A plugin whose manifest declares any event, as its ledger row shows, is offered its own
`weivel.events` under the identity the core registered it with, once its scope was offered and before its activation,
to it alone; one that cannot be offered is refused as a scope that cannot be offered is, and a plugin declaring none is
offered none, whatever it consumes. A plugin reaches it, typed as the standard module's `Events`, by consuming the id:
`publish(topic, payload)` and `subscribe(topic, listener)`, answering a subscription it releases, each answering or
throwing before it returns, a topic it did not declare throwing a `ServiceRefusal`; a listener runs on the program's
thread, and one that throws is logged. A plugin whose activation is not ACTIVATED has its events withdrawn and closed
at once, so its subscriptions hear nothing more. The program delivers on its own thread once at each point: after each
plugin's activation, after an action and before `finished`, before each tick, and whenever the bus wakes a serving
run, the event loop turning once before that delivery and a tick that is due going before a wake, so listeners waking
the run without end never hold back a tick, a timer or the stop request. The bus's wake is a koffi registered
callback: on the program's thread it runs at once, and from another thread koffi relays it to the event loop.

A scope whose definitions cannot be offered, as when a loaded library declares one of the standard ids,
tells that plugin as `refused` with why, every definition already offered withdrawn and the scope released, and the
next plugin is attempted: a further service under a NULL or empty id or one of the standard's seven ids, with no
definition, or with no description or one the check refuses, is refused before anything is offered, as is a list
answered as NULL beside a count above zero, and the host refuses an id given twice, one a loaded library declares and
one another plugin has registered as it is offered. A plugin later in the plan that provides an id a scope already
offered fails its own activation, told as `failed`. A NUL inside an outcome's detail or an
action's failure is written as `\0`. A stop request during an ACTION run's action takes effect once `finished` was
told. An ACTION plan naming both `action_service` and `action_method` calls that method of the object the action's
plugin itself registered under that service id, never an entry's action: a method is a function-valued property of
that object, called on it with the action's arguments and answering as an action does. A plan naming only one of the
two, or either as an empty text, ends the run as a malformed answer, before any library is loaded. A library that
will not load ends the run there, no plugin activated. Loading and activating is one phase: a stop requested during
it, or before `start` answered, takes effect once `started` was told every plugin's outcome, and the run then calls
`stop` with no tick and no action; one during a later call takes effect once that call returns.
The `default` export is this language's convention for an entry, not the standard's.
The core plans each activation over capabilities, under which a consumed one is always optional, so the plan's order
is the library's alone.
