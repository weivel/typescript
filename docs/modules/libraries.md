# Libraries as host services

How the `host` module loads a library and offers its functions to plugins as host services: what a load reads
and refuses, the contracts a library publishes, how a revoked definition is let go, and what a bytes function's failure
throws. How a definition is bound is in [descriptions.md](descriptions.md).
The code is in [src/host/](../source/src/host/README.md), mostly `libraries.ts`.

A plugin reaches a definition service as it reaches any service, through [its context](context.md). For a definition,
the whole call is:

```ts
import type { BoundDefinition } from "@weivel/typescript/host";

const files = context.services.get(context.service<BoundDefinition>("example.files"));
const contents = await files?.read({ path: "notes.txt" });
```

where `example.files` and `read` stand for a definition service's id and one of its operations. `get` answers the
bound object, and the operation's promise resolves with its answer, or `none`, or rejects as
[descriptions.md](descriptions.md) says.

- `host.loadLibrary` throws, reporting to no sink, for an id declared twice or already registered; and
  `registerHostService` and `registerPluginService` throw for an id a live library declares. An id `loadLibrary`'s
  `withheld` names is bound and registered for no plugin, reached through the loaded library alone, and is not the
  library's among the plugins, so the host may offer that id to a plugin itself, as the program offers each plugin its
  own `weivel.events`. A load the core refuses partway is undone as an
  unload before it throws: what it registered is unregistered and its binary closed.
- A service that lists no functions is a definition. What a library's definitions and contracts are stands in a text it
  carries, answered by the function its declaration names in `describedBy`, and such a library loads only on a host
  given a `contractsReader`: a `Standard` is one. `loadLibrary` has the text read and compared with the declaration,
  calls the function it names for each definition once and has what it answered compared with the text, and only then
  looks up the release and the bytes functions. Each fault makes it throw, as the caller's mistake, naming where it is,
  before anything is registered; a reader answering OUT_OF_MEMORY makes it throw an `OutOfMemoryError`. What was read is
  kept until the binary is unmapped and handed out no longer: a published contract's `pointer` then throws a
  `LibraryUnloadedError`, as a call through a definition rejects with one.
- A library's `contracts`, read by the standard beside its services or in place of them, since a library may publish
  contracts alone and declare no service, are each read
  at the load as the operations of its description that answer a status, in its order; the releases, which answer
  nothing, are not among them. Until the unload, `context.provide` of that capability throws a
  `ContractMismatchError` (`code` `contract-mismatch`, `subject` the first of those operations the object does not
  offer as a function) before the core is asked, so a refused implementation is never provided; an object offering
  more, a release or an operation the description does not list, is accepted. A capability no loaded library
  publishes a contract for is provided unchecked, and a second live library publishing one for the same capability
  makes `loadLibrary` throw as the caller's mistake, as does a declaration of neither a service nor a contract, which
  the standard's reader refuses too. The check runs on every provide, which is a call of activation
  and never of a hot path: it adds about 300 ns to a provide of about 3.6 us, measured on Windows under Node 26.
  Until the unload, `context.capabilities.enumsOf` answers the contract's enums, as
  [descriptions.md](descriptions.md) says a bound definition's are answered, and undefined for a capability no loaded
  library publishes a contract for. A provide owes the
  operations of the contract's first shape alone, since a later revision added the rest.
- A contract's description lives as long as the library's binary is open. Its `pointer` throws a `LibraryUnloadedError`
  once the binary is closed, but a pointer read before that is a bare address nothing can guard, so read `pointer`
  again wherever it is needed and never keep what it answered.
- A holder lets go of a revoked definition by calling the `release()` of the `revoked` event it was handed, once it has
  released everything the definition gave it; for any other revocation `release()` does nothing. A holding a watch made
  counts the same. The event object grants the release: whoever the plugin hands it to can end the plugin's holding. A
  call through the definition after the release is the holder's defect and undefined, as any use of memory after its
  free is. The binary is closed once every definition service of the library has had every holding released since the
  unload, a holder the host released, quarantined or forgot counting as released, or once the host's destroy has
  destroyed the core, after which every address a definition answered is invalid. A bytes answer is copied and released
  before its call answers, so no held bytes keep the binary open.
- A library function that answers a status other than 0 throws a `LibraryCallError` carrying the status and the body
  as bytes, and the body's `text` only where it is UTF-8.
