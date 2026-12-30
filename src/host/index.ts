export { Host } from "./host.js";
export { ActivationFailure } from "./activation-failure.js";
export { hostDestroyed, isHostDestroyed } from "./model.js";
export {
  LibraryCallError,
  LibraryUnloadedError,
  OutOfMemoryError,
  type ContractsReader,
  type DescriptionCheck,
  type LibraryContracts,
  type LibraryDefinition,
  type ReaderAnswer,
} from "./libraries.js";
export {
  bindDefinition,
  bindDefinitionSynchronously,
  blockingOperationsOf,
  type BlockingCall,
  type BlockingCalls,
  boundDefinitionOf,
  offersOperation,
  revisionOf,
  type BoundDefinition,
  type SynchronousBoundDefinition,
} from "./description/definition.js";
export type { DefinitionHearer, MadeDefinition } from "./description/made-definitions.js";
export type { PoolArguments } from "./description/operations.js";
export type { DescribedHandle } from "./description/handles.js";
export { DescribedCallError, OperationNotOfferedError, none } from "./description/outcome.js";
export type { NativeValue } from "./description/values.js";
export type {
  ActivationOutcome,
  ActivationStart,
  ActivationState,
  HostDestroyed,
  HostedPlugin,
  HostOptions,
  LibraryFunction,
  LibraryService,
  LoadedLibrary,
  LoadLibraryOptions,
  Plugin,
  PluginAction,
  RegisterAnswer,
} from "./model.js";
