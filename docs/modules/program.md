# The `program` module: the host program

How this package reads the core's `docs/contract/program.md`, and how to run the host program. The code is in
[src/program/](../source/src/program/README.md).

`program` runs any library serving the standard's `weivel.host` (`weivel/host.h`): `runHost(options)` answers a
promise of the exit code, and `node dist/program/bin.js [--end-within <milliseconds>] <host library> <arguments...>`
(the package's `weivel-host`) is the same run from a command line, SIGINT and SIGTERM, or SIGINT and SIGBREAK on
Windows, its stop request, and its process ended within a bound (below).
`startHost(options)` is the same run hosted by a process that goes on doing its own work: it answers a `RunningHost`
once `started` has been told, or once the run ended before that, whose `service(plugin, id)` answers the object the
plugin of that `importName` itself registered under `id` and still has registered, whose `stop()` requests the stop
and answers the exit code, every call the same one, and whose `ended` settles with that code however the run ends;
`runHost` is `startHost` waiting for `ended`. The library's declaration is the `library.json` beside its binary. The
program loads it, asks `start` for the plan, loads the plan's libraries and activates its plugins one at a time in the
plan's order, each entry's export `default` unless `entryExport` names another, tells `started`, then ticks in a SERVE
run or calls the named action in an ACTION run and tells `finished`, releases every plugin, then its scope, then
forgets its events, destroys the event bus, and calls `stop` last, exiting with its code. It withholds `weivel.host`,
`weivel.scope` and `weivel.events` of every library it loads from every plugin, and a withheld id is not the
library's, so the program may offer it. Before the first activation it opens each plugin's scope from the first loaded
library serving `weivel.scope`, the host library first, and offers that plugin alone each definition the
scope answers under the standard's ids (`weivel.config`, `weivel.secrets`, `weivel.paths`, `weivel.log`), bound by its
description, and then each further service the scope lists, when its provider wrote the list, under that service's own
id, bound through the description beside it once `weivel_standard_description_check` passed it; with no such library it offers nothing, and a refused scope tells
the plugin as `refused`, never activated. It reads the clock and passes it in; every other decision is the library's.
A plugin that cannot be registered, its manifest unreadable or refused, is told as `refused` with why; an activation
that throws, as `failed` with the reason its quarantine carries. Once `start` answered OK, whatever ends the run
early, a refusal or a library that will not load, is logged and `stop` is still called. A tick answering a `has_next`
other than 0 or 1 is malformed and ends the run the same way.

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

Every plugin of the plan is registered and its scope opened before the first is activated. At each plugin's turn the
core is asked whether the plugin can be given the `contracts` its manifest names (`Host.supports`, in
`compatibility.ts`): it is offered `weivel.typescript` at `typescriptContractRevision`, every service a loaded library
offers plugins at the revision its declaration states, `weivel.events`, and what its own scope answers, each
definition at the revision its description states, so the one its provider was built with (`revisionOf`). A plugin the
core refuses is told as `refused` with the core's detail and its scope released. An optional service offered at an
earlier revision is withheld from that plugin alone (`Host.withholdFromPlugin`), its get answering nothing, and a
warning says so; its events are still opened for a plugin wishing for later ones, which it never reaches. A scope
answering a definition whose description states no revision is refused, as nothing could be judged by it. It names
every other plugin that is activated or still to come beside that, with what that one is offered itself, and the core
judges which of them will bring what they provide. That is everything the run has, so a needed service nobody brings
refuses the plugin, a later contract of its name is named, and the order of the plan decides nothing but for a plugin
whose activation fails. A capability of another plugin is not compared yet.

A scope whose definitions cannot be offered, as when a loaded library declares one of the standard ids, tells that
plugin as `refused` with why, every definition already offered withdrawn and the scope released, and the next plugin
is attempted: a further service under a NULL or empty id or one of the standard's seven ids, with no definition, or
with no description or one the check refuses, is refused before anything is offered, as is a list answered as NULL
beside a count above zero, as is one under an id the manifest of another plugin of the plan provides, and the host
refuses an id given twice and one a loaded library declares as it is offered. A plugin that registers an id a scope
offers another, without listing it, fails its own activation, told as `failed`. A NUL inside an outcome's detail or an
action's failure is written as `\0`. A stop request during an ACTION run's action takes effect once `finished` was
told. An ACTION plan naming both `action_service` and `action_method` calls that method of the object the action's
plugin itself registered under that service id, never an entry's action: a method is a function-valued property of
that object, called on it with the action's arguments and answering as an action does. A plan naming only one of the
two, or either as an empty text, ends the run as a malformed answer, before any library is loaded. A library that will
not load ends the run there, no plugin activated. Loading and activating is one phase: a stop requested during it, or
before `start` answered, takes effect once `started` was told every plugin's outcome, and the run then calls `stop`
with no tick and no action; one during a later call takes effect once that call returns. The `default` export is this
language's convention for an entry, not the standard's. The core plans each activation over capabilities, under which
a consumed one is always optional, so the plan's order is the library's alone.

## The end is bounded

Node keeps a process for as long as a timer or a socket is open, and a plugin's `deactivate` may never settle, so either
would keep a program that was asked to end. So the command line's process ends within `--end-within` milliseconds, a
whole number from 1 to 2147483647, 15000 (`endWithinMilliseconds`) unless a program's caller says otherwise, the same
option and the same default in every language's host program (`src/program/ending.ts`).

- The time counts once from the stop request, whatever the run was doing then, or, when none came, from the moment the
  run left its plan: a tick refused, an action finished, a failure. It goes on past `stop` until the process is gone. No
  change of the system's time moves it, and while the machine sleeps it stands still.
- A request counts during an activation and during an action too, since one that hangs has to end as well. Whichever
  outlasts the bound is cut off, and `started`, `finished` and `stop` are then never called. A program whose actions or
  activations take long after a request passes a longer bound.
- A run that ends in time is not touched: Node ends the process as soon as nothing is open any more, everything written
  and every file operation under way finished.
- A thread of the addon's own counts the time and ends the process (`addon/bounded_end.h`), so nothing a plugin does on
  the program's own thread, a loop without an end included, holds it up. It counts from a terminate signal sent while
  that thread is held too, which Node would not hear, as the addon hears the signals beside Node.
- When the time is over, that thread says on standard error what has not ended: the plugin being activated or released
  by its manifest, the action by its name, the imports that have not settled, those still connecting included, the calls
  other programs made into this one, or the closing of the calls between programs. Where the program's own thread is
  free it adds the kinds of what is still open (`Timeout`, `TCPServerWrap`), which Node tells and Bun does not. The
  process then ends where it stands, with the code `stop` answered, or with 1 when `stop` had not answered: no exit
  handler runs and no library is unloaded, since either may hang. What a blocking call still running holds, its handles
  and its library, is never freed under it.
- What was written to `process.stdout` and `process.stderr` goes out first as long as somebody reads it, for at most a
  second, also where a write to a full pipe holds the program's own thread, as on Windows: the end waits for both
  pipes to be read (`FlushFileBuffers`). A pipe nobody reads keeps the rest and takes no time from the other, but a
  plugin whose own thread is stuck writing to it never writes what would have come after, to either. What a program
  whose thread something else holds had not handed over yet is lost. The line itself is lost only where nobody reads
  or where the machine gives no thread of the process a turn in that second. In Bun the two streams take nothing more
  from then on, so what is written in that second is lost.
- A terminate signal that arrives once the run ended, while something a plugin or a library left still holds the
  process, ends it at once in the same way. A further one that arrives before the run ended changes nothing, one every
  millisecond included. Only a sender that never pauses, so that the next signal always waits already, can hold up Node
  itself on Linux, which begins a short sleep again at each: the run may then reach its bound and end with 1. From the
  run's end on the signals reach the addon alone, so one that comes while Node itself is ending cannot end the process
  without the run's code, and a listener a plugin left hears none.
- Whoever writes a plugin has that long from the stop request, together with every other plugin of the run, to leave.
  What must not be lost is saved in `deactivate` first, before anything that can wait, and awaited there: a file or a
  request still under way at the bound is cut off. Close every timer, socket and watcher in `deactivate`: one left open
  costs the program its whole bound, though it no longer holds it for ever.
- A host library that ends its plugins itself, with a shorter time of its own, comes first and can still log and clean
  up. Whatever it leaves for `stop` to remove stays when the program's time is over before.
- Only the command line does this, since the process is its own. A program that hosts a run with `startHost` keeps its
  process: it calls `stop()`, waits as long as it likes, and ends its process itself.
- All this needs `weivel_addon.node`, as a call between programs does. Without it the program says once, as it starts,
  that its end is not bounded for a plugin that holds the program's thread: that thread then counts the time itself,
  gives what was written a second to go out and calls `process.exit`, which a library whose unloading hangs holds up.
  A terminate signal that comes while Node itself is ending then ends the process without the run's code.
  On Windows Node waits in the write itself for a pipe that is full, so there a pipe nobody reads holds that thread too.
- An addon that is there but does not load, damaged or built for another platform, is no missing one: the program says
  so in one line that names the file and exits with 1 before it runs anything, since calls between programs and blocking
  calls would fail with it too. Replace the file, or remove it to run without.
- A process ends once, so the addon bounds one end for each: `main` called again in the same process says so and answers
  1. A program that hosts several runs uses `startHost`.
- On Windows two hangs of a library are out of reach. When Node leaves by itself, with nothing open any more, the system
  ends every other thread, the clock's too, before it tells the libraries still loaded, so one that hangs there keeps
  the process. And one that hangs as it is loaded or unloaded holds the loader's lock, which the thread that would hear a
  terminate signal waits for: the signal goes unheard, though a clock that counts already still ends the process.

## Calls between programs

A plan that exports or imports (`weivel/host.h`'s `exports` and `imports`) carries calls between host programs over the
standard's wire engine (`weivel/wire_engine.h`), which this package drives through its Node-API addon,
`weivel_addon.node` beside the core and the standard, and never through a codec of its own; a plan that does neither
opens no wire before a join asks for one (below). The addon takes an engine of the very version it was built for and no
other, and the package takes only an addon of the version whose records it reads. Once the plan's libraries are loaded
the program opens one wire: it hands the engine each contract a loaded library publishes, registers and listens at each
export, and connects the imports beside one another, logging an export, an import or a contract the engine refuses and
going on. Imports that cannot connect are logged in the plan's order, so a failure is said only once every import before
it answered, up to five seconds later behind a busy endpoint. A connect waits on a thread of the wire's pool, so one at a
busy endpoint never holds the event loop. The program activates the plan's plugins only once each import's list was read
whole and every mirror it named settled, the import ended, or a stop was requested. An import that ended, also by the
five seconds of its handshake on a loaded computer, is not connected again in that run: what it provided stays missing
until the importing program is started again or its host library answers a join for it. The log names a deadline that
passed, and says nothing when the other program closed the connection or died.

Each provider another program lists is stood as one mirror plugin of its import name and identity, providing each
capability the list names for it: an object holding one method per status operation of the contract, each a call that
crosses at once and resolves as a bound definition's method does (an answer, several answers keyed by name, `none`, or a
`DescribedCallError` carrying the provider's refusal). What NULL answers as is one function for both, so an answer read
through a mirror is an input of a bound definition as it is, and the other way round. Like a bound definition it offers
no release operation: a handle it answers frees itself with `release()`, once, however often that is called. Once the
plan's plugins are activated, each activated plugin's implementation of a capability an export names is served from the
engine's SERVE records on the event loop: the method of the operation's name is called with the inputs read by the
contract, its answer crossing back as the provider's, a thrown `DescribedCallError` with the status it carries, and any
other error as a refusal, so a method throws one only when nothing was done. An answer that cannot cross is told as an
unknown outcome, with a line in the log, since the method ran. A handle it answers is lent across until the other side
releases it, when the release of that operation's name is called with it.

The event loop is the engine's one drain thread and is marked as its event loop; every connection is read and written
by the standard's pump on threads of its own, and every call the engine runs in C (a C provider's operation, a
release, a transport's end) runs on the standard's pool, so a C caller on the loop may wait for its answer (records
spec, section 10.7): a call a provider's handler makes, after any await within that handler, names the SERVE it
answers, and a C call it makes on the loop through a bound definition is bracketed with the engine's `enter_serve` and
`leave_serve`, so it carries that call's cause, and a call nested in a C caller's wait on the loop is refused at once
rather than waiting for the loop it holds. The run's end keeps rev 48's and rev 59's order: every connect that waits
given up and awaited, every provider withdrawn,
the exports' connections ended and each one's drop's cancels awaited, then the plugins released, then every withdrawn
provider awaited idle, then each import ended and every mirror forgotten and released, and the wire closed while the
libraries whose contracts it took are still loaded. What does not cross yet: a definition or a description in a value
(a listener handed across, a definition answered). The program also hands its host the standard's pool, so
every `@blocking` C operation runs there rather than on libuv's thread pool ([descriptions.md](descriptions.md)).

### Joins

A serving run's `tick` may answer `joins` beside its next time: each an id, an endpoint and a secret, which the program
connects to while it serves. The rules are `weivel/host.h`'s; what this program adds to them:

- The provider is told of each state through `joined`: CONNECTING once the connect was handed to a thread, or NOT_OPENED;
  LISTED once the other program's list was read and every mirror it named settled; ENDED once the join's mirrors were
  released, so the next join gets their names. `joined` is never called during another call of the provider, nor once a
  stop was requested, and a round of states told is followed by a tick at once.
- States are told after every wake of the run, once the events were delivered, so events that never pause hold none up.
- An answer with a malformed join connects none of its joins and ends the run, the log naming the join. A `joined` that
  refuses ends the run too.
- A wire that cannot be opened, as without the addon, is told as NOT_OPENED, its detail being what the log says as well.
- A contract the engine had no memory for is handed in again at the next join. One it refuses is logged once and holds
  up no join: a capability of it is not mirrored.
- A join's end is the provider's to judge, so the log tells it as information, and says nothing of one whose other
  program closed or died.
- Each secret the program is handed, a join's, an import's and an export's, is overwritten with zeros once the wire has
  its own copy, however the taking ends, also when the run ends before it reached the plan's or the answer carrying them
  cannot be read to its end, and so is the addon's copy once the connect returned.
- What a caller's log throws surfaces as an uncaught exception of the process, and neither ends the run nor loses a
  state, nor does it reach a plugin that logs. Once the run leaves, it surfaces only when `stop` answered, since the
  exception may end the process, so a plugin whose release never ends keeps it unsaid. A log is called without waiting,
  so what one answers as a promise, and its rejection, is the caller's own.

A process may start and end one host after another, as an application's plugin entry does. A wire closed lets go of its
callback and buffers with its engine, so nothing of the run stays reachable through it, and the pool of the `@blocking`
operations is closed as the run ends: it refuses every later call, answers the ones still running, and then ends its
threads. What stays until the environment's teardown is some hundred bytes of state per wire and per pool, since their
functions may still be called. A wire closed while it still serves calls answers one whose method runs as an unknown
outcome, and refuses one whose method was not begun, which then never begins. Its providers hear every release left
before `close` returns, but for a handle a running method was handed, which is released once every method handed it
settled, and one a method answers after the close, which is released as it answers. A method that never settles keeps
its handles, as when only its connection ends.

A wire still open when its environment tears down (a worker terminated, or the process ending) stops waking the loop
at once, and its connections are ended and its threads joined and freed on a thread of its own, so a provider or a
`@blocking` operation still running never holds the teardown; what it holds is freed once it returns, or ends with the
process. The memory such an operation was handed stays the addon's until then and is freed with its return, so a
program that ends one worker after another in the middle of calls keeps nothing its calls were handed. What the
operation answers after its environment ended, a handle it opened among it, nobody is left to release.
