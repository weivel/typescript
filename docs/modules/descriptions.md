# Definitions bound from a description

How the `host` module binds a definition service from what its library's text says of it: the load, the bound
object's methods, what they take and answer, handles, which thread a call runs on, and an operation the provider does
not offer. The code is in [src/host/description/](../source/src/host/description/README.md).

- A definition service is registered as its `BoundDefinition`, built from what the library's text says of it alone
  ([src/host/description/](../source/src/host/description/README.md)): no file of this package names a type of any
  library it binds. The host's `contractsReader` reads the text and holds the library to it first, as
  [libraries.md](libraries.md) says.
  At the load each description is read, and every struct it names is built as a koffi struct from
  its members in order, each member's offset and size and the struct's size compared with what koffi computes, and a
  definition's operations laid among its members by offset; any difference, or a kind this binding does not know,
  refuses the load as the caller's mistake. Which kinds each role takes, the shape of a refusal and a release, and where
  the context lies are the reader's rules, which this binding does not repeat. The layouts and every operation's
  prototype are built once per distinct description, whichever library or run of the process loads it, never on a call.
  Beside each struct's layout the load builds the struct koffi writes
  from a JavaScript value, its texts, arrays and the structs they reach typed, so a call hands koffi one checked image
  per input and koffi writes it during the call; only a value tree, and a struct reached through a cycle of two or more
  structs, which no koffi struct can name, are written into the call's own memory. Each operation keeps one answer block
  per answer and one refusal block, emptied before every call, in an `ArrayBuffer` of JavaScript's own whose address C
  is handed, so a scalar costs no call into koffi. All else C answers is copied before it is read, and nothing here
  makes an `ArrayBuffer` over C's memory, as `koffi.view` does: V8 frees one on a thread of its own, and Node on Windows
  aborts the process, on an assertion of libuv's `async.c`, when that falls into the end of a worker or of the program
  ([nodejs/node#67417](https://github.com/nodejs/node/pull/67417)). The one hand layout is `description.h`'s, beside the
  standard module's layout of `value.h`, and both are checked against the standard's `layouts` program.
- A `BoundDefinition` is a frozen object with no prototype holding one async method per operation that answers a
  status, named as the operation; the releases are not methods, since the binding calls them. `boundDefinitionOf`
  answers the `{ library, pointer }` it stands for. A method takes one object keyed by its input parameters' names,
  a left-out input its kind's zero (0, NULL, or an empty array, bytes or texts): a number for a u32 or an f64; a number
  that is a safe integer or a bigint for a u64, an i64 or a size, refused beyond the kind's range; a string or null for
  a text; an array of strings and nulls for texts; a `Uint8Array` for bytes; an array for a counted array; a plain
  object for a struct, held or pointed at, keyed by member name; a native value (null, boolean, finite number, string,
  array, plain object) for a value tree, `undefined` standing for NONE only at its root, and for a pointer to a value
  `none`, a value of kind NONE where `undefined` is NULL; and a handle object for a
  handle. Every `size` and every count the binding fills itself, and a caller writing one, or naming anything the
  operation or struct does not take, is refused with a `TypeError` before the call, as is a value its kind does not
  hold; a text holding a NUL is refused with an `EmbeddedNulError`. Structs nest at most 1000 levels below the one
  a call takes, `WEIVEL_STANDARD_VALUE_DEPTH_LIMIT` as for a value tree, and a deeper input is refused with a
  `TypeError` before the call.
- A plugin reads the enums of a definition it got with `context.services.enumsOf(definition)`, never by copying their
  numbers: each enum its description lists, by the name its header spells, holding its entries' numbers by the names
  the header spells them, so `enumsOf(definition).example_kind.EXAMPLE_KIND_DONE` is a number. `weivel_status`
  stands beside them, its entries as `core.h` spells them, since every operation answers one and a
  `DescribedCallError` carries it, though a description need not list it, a role fixing it; a description that lists
  it keeps its own, and one listing a `weivel_status` that is not `core.h`'s refuses the load as the caller's mistake.
  The answer and each enum are frozen and have no prototype, and a definition an answer carries answers its own
  description's. Since a plugin is bundled with its own copy of this package, the enums are reached through its
  context, which the host's copy built, and never through a function a plugin imports; an object no description
  bound, as one a plugin registered, answers undefined.
- A plugin reads them through `context.requireEnums(enums, names, of)`, `names` the entries it reads of each enum by
  name, which answers exactly those, typed by `names`, and throws a `TypeError` naming the first enum or entry the
  description lacks, so a name it does not carry stops the activation rather than reading as undefined in every
  comparison.
- A method resolves on OK with the answer copied into JavaScript values: a single answer parameter as its value, more
  than one as an object keyed by parameter name, none as `undefined`. A struct answers every member but its leading
  `size`, its counts, its context and storage, a NULL pointer, a NULL handle and a value of kind NONE; an integer of
  64 bits answers as a number within 2^53 and a bigint beyond; a NULL text answers null; a NULL counted array, texts or
  bytes answers empty beside a count of 0, and beside a count above 0 cannot be read. On
  NONE it resolves with `none`, a symbol of the host module. On any other status it rejects with a
  `DescribedCallError` carrying the `operation`, the `status`, and the refusal's `detail` and `fix` for REFUSED, both
  null otherwise. A `status` of OUTCOME_UNKNOWN (5) says the call may have been carried out and gave no usable answer,
  by another program or by a library in this one whose answer cannot be read, so its caller asks before it does the
  work again; its `detail` is this side's reason, when it has one. Every answer and the refusal are released in a `finally` through the release the description names
  for them, a struct or a tree through the answer handed in; an answer naming no release, as a text the provider
  keeps, is released by no one. An answer nesting structs deeper than 1000 levels, or a value tree holding a key twice
  in one record, cannot be read either, its answer released all the same.
- A definition an answer carries beside its description (a DESCRIBED_DEFINITION, its `type` naming the DESCRIPTION
  member of the same struct) is bound only when its member is read, never while the answer is, so the answer holds a
  getter in its place, not enumerable, so a spread or a JSON of the answer reads none, and the DESCRIPTION member
  answers nothing: the first read passes the description to the host's `contractsReader` to be checked, reads it, and
  binds the definition through it, frozen and the same object at every read after. The check runs at every such read,
  and the layouts and prototypes are built once per distinct description, kept by what it says rather than where it
  lies, since koffi frees no type it made and a provider answers a definition of one description again and again. A NULL
  definition is left out, its description unread; a NULL description, one the check refuses, or a binding given nothing
  to check it with throws a `DescribedCallError` of OUTCOME_UNKNOWN at that read, since the call was made, and a member
  first read once its answer was released throws a `TypeError`. An answer holding such a member is kept until its
  `release()`, as one carrying a definition is, and releasing it ends every definition read from it before the answer is
  freed.
- A handle answer becomes a frozen object whose only member is `release()`, handed back as an input of an operation
  taking that handle type. `release()` frees it once through the release its description names; a second call, or one
  after the unload, does nothing, and a released handle handed as an input is refused with a `TypeError`. The unload
  releases every handle of the library still held, while the binary is still open. Whoever releases it, a handle is
  freed only once every call that was handed it, in a struct too, has returned, and an answer it was got through only
  after it, so a release asked for meanwhile waits, and nothing waits for it. The release itself runs on the event
  loop, whichever call it follows, and the standard lets no description mark one blocking: it only lets go, and must
  not wait for what still runs, which ends and frees itself. A call that never returns keeps its handle, its memory and
  the library to the end of the process, which [program.md](program.md) bounds.
- A definition handed in as an input (a DEFINITION parameter of the INPUT role, its `type` naming one of the
  description's `definitions`) is written from a plain object holding one function per operation of that nested
  description that answers a status, by the operation's name; one left out is NULL in the struct, and a name the
  nested description gives no such operation, or a value there that is no function, is refused with a `TypeError`
  before the call. The struct lives in the call's own memory, as `description.h` lends it for the call alone. Each
  function takes one object of its inputs by parameter name, read through the nested description as an answer is, and
  answers the status it returns, OK when it returns nothing, the one a `DescribedCallError` it throws carries, and
  REFUSED for any other error, which it is left to catch itself to report. An operation of a handed-in definition that
  answers, refuses, or takes a handle or a definition refuses the load, since nothing hands one in yet that needs it.

  The functions are let go when the standard ends the definition's life ("How long a definition handed in lives" in
  its `docs/descriptions.md`): at the answer when the call refused or the description's `borrowing` names the
  operation, else once every handle it answered is released, a release from inside one of the functions taking effect
  when that function returns, and with no handle answered only once what was called is released, at the latest at the
  unload.

  Where the host was given `blockingCalls`, the functions are those of a C definition the addon makes with
  `weivel_standard_closures_make`, which any thread may call. A call on the event loop's own thread is answered there;
  one from another thread waits for the loop, so a loop that itself waits for that thread waits for ever. Once the
  environment ended, as a terminated worker's does, every call answers REFUSED, one that waited for the loop included,
  so a provider may go on calling what it kept. A C definition is let go of when its functions are, which refuses at
  once each call that waits for the loop. It is never freed, since nothing tells when the last thread has left it: the
  library is lent it again for the next definition of the same description, one handed to a definition its answers
  carry included, so a library costs as many as it was lent at once, however many requests it serves. Those of an
  unloaded library, a few kilobytes each, stay unused to the end of the process. A provider that calls one it was only
  lent, or has let go of, breaks the contract: it is answered REFUSED, and once that C definition was lent again it
  reaches whoever is lent it now, always of the same description and through the same library.

  Without `blockingCalls`, and for a definition a host bound itself with `bindDefinition`, each function is a koffi
  registered callback, of which koffi holds at most 8192 in a process, so an operation called without end that neither
  borrows nor answers a handle fails in the end: its header names it `@borrows`, or it answers a handle. Such a
  callback belongs to its environment: a call that comes after that ended crashes the process, and a terminated worker
  does not end before the blocking calls that tell one have returned.
- `bindDefinitionSynchronously` binds as `bindDefinition` does, each method answering, or throwing, as its call
  does, so an interface whose calls wait for nothing, as `weivel.events`, can be offered as synchronous; a blocking
  operation still answers a promise.
- An operation its description does not mark blocking runs on the calling thread when the method is called; the
  promise is the method's shape, not a worker. An operation it marks blocking (its `blocking` list, as the standard's
  `docs/descriptions.md` states) runs on the standard's pool through `weivel_standard_calls_invoke`, whatever it
  takes, when the host was given `blockingCalls`, which the host program gives it whenever the wire's addon lies
  beside it. `blockingOperationsOf(bound)` names those operations. The pool runs each call on a thread of its own at
  once, up to its ceiling (1024 threads, 256 in a 32-bit process), and a call beyond it rejects. Without the addon a
  blocking call runs on koffi's worker instead, which shares the runtime's few threads (Node's four, unless
  `UV_THREADPOOL_SIZE` says otherwise) with every file read and name lookup: calls beyond them wait for one another,
  as many silent ones as there are threads stop all of it, and koffi queues 256 at once unless configured otherwise
  and refuses the next, which then rejects. A call that waits in that queue cannot be taken back, so it runs, however
  long after the unload, on handles and a library that are still there. The event loop stays free on either.
- What a blocking call points at (its structs, texts, bytes, arrays, answers and refusal) is copied into memory of that
  call alone, which never moves, so the caller may change what it handed in at once. The memory is freed once the
  call returned and its answers were copied out, or when the answer that lives in it is released, whoever gave up
  waiting meanwhile. On the pool it is the addon's, so it outlives even the environment the call was made in
  ([program.md](program.md)).
- A holding outlives the unload, so a bound method
  stays callable until the binary closes, and rejects with a `LibraryUnloadedError` from then on; a blocking call
  still running then keeps the binary mapped until it returns, and what the standard's pool prepared for the library's
  operations is freed just before the unmap. An operation named `then` refuses the load, since it
  would make the bound object a thenable that every `await` calls.
- An operation whose pointer lies past the `size` its definition answered, or is NULL there, is not offered: its
  method rejects with an `OperationNotOfferedError`, the caller's mistake, before anything is called. An element of a
  pointer or an array this binding does not know, or a struct element the description does not describe, refuses
  the load. The walks that write and read structs keep their own stack rather than recursing, so the depth limit is
  reached on any stack.
