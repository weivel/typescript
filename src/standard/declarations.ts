import koffi from "koffi";
import { coreStructs } from "../core/declarations.js";

type KoffiType = ReturnType<typeof koffi.opaque>;
type TypeSpec = string | KoffiType;

const text = "const char *";
const count = "size_t";
const pointer = "void *";
const sizeField = { size: "uint32_t" } as const;

/** @remarks Anonymous, as the core's declarations are, so a module evaluated twice in one process is not refused. */
function structOf(fields: Record<string, TypeSpec>): KoffiType {
  return koffi.struct(fields);
}

const weivel_standard_refusal = structOf({
  ...sizeField,
  code: "uint32_t",
  detail: text,
  fix: text,
  path: text,
  storage: pointer,
});
const weivel_standard_validation_options = structOf({
  ...sizeField,
  well_known_services: koffi.pointer(coreStructs.weivel_strings),
});
const weivel_standard_validation = structOf({
  ...sizeField,
  valid: "uint32_t",
  paths: coreStructs.weivel_strings,
  refusal: weivel_standard_refusal,
  storage: pointer,
});
const weivel_standard_identity = structOf({
  ...sizeField,
  kind: "uint32_t",
  name: pointer,
  name_length: count,
  segments: koffi.pointer(text),
  segment_count: count,
  commit: text,
  commit_length: count,
});
const weivel_standard_discovered_plugin = structOf({
  manifest: pointer,
  manifest_path: text,
  identity_path: text,
  identity_id: text,
  repository_name: text,
  identity: weivel_standard_identity,
  entry_path: text,
  entry_present: "uint32_t",
});
const weivel_standard_discovery_failure = structOf({ file: text, refusal: weivel_standard_refusal });
const weivel_standard_discovery = structOf({
  ...sizeField,
  plugins: pointer,
  plugin_count: count,
  failures: pointer,
  failure_count: count,
  refusal: weivel_standard_refusal,
});
const weivel_standard_library_function = structOf({
  name: text,
  symbol: text,
  kind: "uint32_t",
  context: "uint32_t",
});
const weivel_standard_library_service = structOf({
  id: text,
  functions: koffi.pointer(weivel_standard_library_function),
  function_count: count,
  revision: "uint32_t",
  host_only: "uint32_t",
});
const weivel_standard_library_contract = structOf({ capability: text, revision: "uint32_t" });
const weivel_standard_library_made = structOf({ id: text, revision: "uint32_t" });
const weivel_standard_library = structOf({
  ...sizeField,
  import_name: text,
  version: text,
  release: text,
  services: koffi.pointer(weivel_standard_library_service),
  service_count: count,
  storage: pointer,
  contracts: koffi.pointer(weivel_standard_library_contract),
  contract_count: count,
  described_by: text,
  made_at_run_time: koffi.pointer(weivel_standard_library_made),
  made_at_run_time_count: count,
});
const weivel_standard_contract = structOf({
  id: text,
  revision: "uint32_t",
  table: "uint32_t",
  answered_by: text,
  description: pointer,
});
const weivel_standard_mirror_list = structOf({
  ...sizeField,
  templates: koffi.pointer(text),
  count,
  storage: pointer,
});
const weivel_standard_service_refusal = structOf({ ...sizeField, detail: text, fix: text, storage: pointer });
const weivel_standard_setting_value = structOf({
  kind: "uint32_t",
  boolean: "uint32_t",
  number: "double",
  text,
  text_length: count,
});
const weivel_standard_setting = structOf({ key: text, value: weivel_standard_setting_value });
const weivel_standard_settings = structOf({ ...sizeField, settings: pointer, count, storage: pointer });
const weivel_standard_setting_answer = structOf({ ...sizeField, value: weivel_standard_setting_value, storage: pointer });
const weivel_standard_settings_file = structOf({ ...sizeField, path: text, storage: pointer });
/** A definition's operations are function pointers the provider fills; this layer lays them out and calls none. */
const weivel_standard_config = structOf({
  ...sizeField,
  context: pointer,
  all: pointer,
  get: pointer,
  set: pointer,
  release_settings: pointer,
  release_answer: pointer,
  release_refusal: pointer,
  get_tree: pointer,
  release_tree: pointer,
  settings_file: pointer,
  release_settings_file: pointer,
});
const weivel_standard_secret = structOf({ ...sizeField, bytes: pointer, length: count, storage: pointer });
const weivel_standard_secrets = structOf({
  ...sizeField,
  context: pointer,
  remove: pointer,
  get: pointer,
  set: pointer,
  release_secret: pointer,
  release_refusal: pointer,
});
const weivel_standard_value = structOf({
  kind: "uint32_t",
  boolean: "uint32_t",
  number: "double",
  text: pointer,
  length: count,
  items: pointer,
  entries: pointer,
  count,
});
/** `key` is read by `key_length`, as a value's text is by `length`. */
const weivel_standard_entry = structOf({ key: pointer, key_length: count, value: weivel_standard_value });
const weivel_standard_value_tree = structOf({ ...sizeField, root: weivel_standard_value, storage: pointer });
const weivel_standard_paths = structOf({ ...sizeField, context: pointer, cache: pointer, config: pointer, plugin: pointer });
const weivel_standard_log = structOf({ ...sizeField, context: pointer, write: pointer, release_refusal: pointer });
const weivel_standard_scope_service = structOf({ id: text, definition: pointer, description: pointer });
const weivel_standard_scope = structOf({
  ...sizeField,
  config: pointer,
  secrets: pointer,
  paths: pointer,
  log: pointer,
  storage: pointer,
  services: pointer,
  service_count: count,
});
const weivel_standard_scopes = structOf({
  ...sizeField,
  context: pointer,
  open: pointer,
  release_scope: pointer,
  release_refusal: pointer,
});
const weivel_standard_host_library = structOf({ binary: text, declaration: text });
const weivel_standard_host_plugin = structOf({ directory: text, manifest: text, entry: text });
const weivel_standard_host_plan = structOf({
  ...sizeField,
  mode: "uint32_t",
  libraries: pointer,
  library_count: count,
  plugins: pointer,
  plugin_count: count,
  action_plugin: text,
  action_name: text,
  action_arguments: weivel_standard_value,
  storage: pointer,
  action_service: text,
  action_method: text,
  event_queue_capacity: "uint32_t",
  exports: pointer,
  export_count: count,
  imports: pointer,
  import_count: count,
});
const weivel_standard_host_outcome = structOf({ manifest: text, state: "uint32_t", detail: text });
const weivel_standard_host_join = structOf({ id: "uint64_t", endpoint: text, secret: pointer, secret_length: count });
const weivel_standard_host_joined = structOf({
  ...sizeField,
  state: "uint32_t",
  id: "uint64_t",
  why: "uint32_t",
  was_listed: "uint32_t",
  detail: text,
  capabilities: pointer,
  capability_count: count,
});
const weivel_standard_host_next = structOf({ ...sizeField, has_next: "uint32_t", next: "int64_t", storage: pointer, joins: pointer, join_count: count });
const weivel_standard_host = structOf({
  ...sizeField,
  context: pointer,
  start: pointer,
  started: pointer,
  tick: pointer,
  finished: pointer,
  stop: pointer,
  release_plan: pointer,
  release_next: pointer,
  release_refusal: pointer,
  joined: pointer,
});
const weivel_standard_event = structOf({
  ...sizeField,
  topic: text,
  publisher: text,
  payload: weivel_standard_value,
  dropped: "uint64_t",
});
const weivel_standard_event_listener = structOf({ ...sizeField, context: pointer, hear: pointer });
const weivel_standard_events = structOf({
  ...sizeField,
  context: pointer,
  publish: pointer,
  subscribe: pointer,
  release_subscription: pointer,
  release_refusal: pointer,
});
const weivel_standard_event_bus_options = structOf({ ...sizeField, queue_capacity: "uint32_t", wake: pointer, wake_context: pointer });

/**
 * Every struct the standard's headers declare by name but `weivel/description.h`'s, laid out field for field as the
 * headers lay them out. The core's structs they embed or point at (weivel_strings, weivel_manifest) are the core's
 * own declarations, and a description's are the host's, which alone reads one.
 */
const weivel_standard_host_export = structOf({
  capabilities: pointer,
  capability_count: count,
  endpoint: text,
  secret: pointer,
  secret_length: count,
});
const weivel_standard_host_import = structOf({
  endpoint: text,
  secret: pointer,
  secret_length: count,
});
const weivel_standard_wire_header = structOf({
  ...sizeField,
  kind: "uint32_t",
  call: "uint64_t",
  operation: "uint32_t",
  status: "uint32_t",
});
const weivel_standard_wire_buffer = structOf({
  ...sizeField,
  bytes: pointer,
  length: count,
  capacity: count,
});
const weivel_standard_wire_limits = structOf({
  ...sizeField,
  frame_bytes: count,
  nodes: count,
  memory_bytes: count,
  depth: "uint32_t",
});
const weivel_standard_wire_handles = structOf({
  ...sizeField,
  context: pointer,
  identify: pointer,
  find: pointer,
  name_definition: pointer,
  find_definition: pointer,
  hold_answer: pointer,
  held_answer: pointer,
});
const weivel_standard_wire_staged_references = structOf({
  ...sizeField,
  context: pointer,
  handles: pointer,
  identify_description: pointer,
  find_description: pointer,
});
const weivel_standard_wire_session = structOf({
  ...sizeField,
  secret: pointer,
  secret_length: count,
  fingerprint: pointer,
  deadline_milliseconds: "uint32_t",
});
const weivel_standard_wire_driver_capability = structOf({
  entry: "uint64_t",
  capability: text,
});
const weivel_standard_wire_driver_callbacks = structOf({
  ...sizeField,
  context: pointer,
  mirror: pointer,
  withdrawn: pointer,
  provider_idle: pointer,
  ended: pointer,
  log: pointer,
  listed: pointer,
  connected: pointer,
  serve: pointer,
  release: pointer,
  let_go: pointer,
  cancels_ran: pointer,
});
const weivel_standard_wire_driver_options = structOf({
  ...sizeField,
  callbacks: pointer,
  limits: pointer,
  bounds: pointer,
  withdrawal_milliseconds: "uint32_t",
  thread_ceiling: "uint32_t",
});
const weivel_standard_wire_engine_area = structOf({
  ...sizeField,
  in: pointer,
  in_capacity: count,
  out: pointer,
  out_capacity: count,
  out_length: count,
  in_length: count,
});
const weivel_standard_wire_engine_bounds = structOf({
  ...sizeField,
  entries: "uint32_t",
  stand_ins: "uint32_t",
  kept_answers: "uint32_t",
  descriptions: "uint32_t",
  blocking_per_connection: "uint32_t",
  blocking_per_export: "uint32_t",
  nonblocking_per_connection: "uint32_t",
  nonblocking_per_export: "uint32_t",
  feed_frames_high: "uint32_t",
  feed_frames_bound: "uint32_t",
  records_high: "uint32_t",
  records_bound: "uint32_t",
  kept_stand_ins: "uint32_t",
  kept_answer_bytes: "uint64_t",
  frames_high: "uint32_t",
  frames_bound: "uint32_t",
  program_descriptions: "uint32_t",
});
const weivel_standard_wire_engine_options = structOf({
  ...sizeField,
  version: "uint32_t",
  limits: pointer,
  bounds: pointer,
  wake: pointer,
  wake_context: pointer,
  submit: pointer,
  submit_context: pointer,
  seed: "uint64_t",
  withdrawal_milliseconds: "uint32_t",
  waits: pointer,
  waits_context: pointer,
});
const weivel_standard_wire_engine_opening = structOf({
  ...sizeField,
  role: "uint32_t",
  export_id: "uint64_t",
  secret: pointer,
  secret_length: count,
  nonce: pointer,
  deadline_milliseconds: "uint32_t",
  now: "int64_t",
  try_write: pointer,
  try_write_context: pointer,
  signal: pointer,
});
const weivel_standard_wire_engine_provider = structOf({
  ...sizeField,
  capability: text,
  import_name: text,
  identity: text,
  serving: "uint32_t",
  definition: pointer,
  token: "uint64_t",
  capabilities: pointer,
  definitions: pointer,
  capability_count: count,
});
const weivel_standard_wire_engine_adoption = structOf({
  ...sizeField,
  kind: "uint32_t",
  token: "uint64_t",
  description: pointer,
  offered: pointer,
  offered_length: count,
  handle_type: text,
});
const weivel_standard_wire_engine_functions = structOf({
  ...sizeField,
  version: "uint32_t",
  create: pointer,
  destroy: pointer,
  advance: pointer,
  next_deadline: pointer,
  mark_thread: pointer,
  records: pointer,
  contract: pointer,
  export_capabilities: pointer,
  provide: pointer,
  withdraw: pointer,
  open: pointer,
  feed: pointer,
  take: pointer,
  writable: pointer,
  end: pointer,
  adopt: pointer,
  call: pointer,
  invoke: pointer,
  answer: pointer,
  release: pointer,
  description: pointer,
  stand_in: pointer,
  is_stand_in: pointer,
  run: pointer,
  mirrored: pointer,
  forget: pointer,
  enter_serve: pointer,
  leave_serve: pointer,
});
const weivel_standard_wire_pool_job = structOf({
  run: pointer,
  next: pointer,
});
const weivel_standard_wire_pool_options = structOf({
  ...sizeField,
  thread_ceiling: "uint32_t",
});
const weivel_standard_wire_pool_functions = structOf({
  ...sizeField,
  create: pointer,
  submit: pointer,
  stop: pointer,
  destroy: pointer,
});
const weivel_standard_wire_pump_options = structOf({
  ...sizeField,
  limits: pointer,
  bounds: pointer,
  withdrawal_milliseconds: "uint32_t",
  wake: pointer,
  wake_context: pointer,
  submit: pointer,
  submit_context: pointer,
});
const weivel_standard_wire_pump_functions = structOf({
  ...sizeField,
  create: pointer,
  engine: pointer,
  listen: pointer,
  connect: pointer,
  end: pointer,
  accepted: pointer,
  connected: pointer,
  ended: pointer,
  stop: pointer,
  destroy: pointer,
  stop_connecting: pointer,
});

export const standardStructs = {
  weivel_standard_refusal,
  weivel_standard_validation_options,
  weivel_standard_validation,
  weivel_standard_identity,
  weivel_standard_discovered_plugin,
  weivel_standard_discovery_failure,
  weivel_standard_discovery,
  weivel_standard_library_function,
  weivel_standard_library_service,
  weivel_standard_library_contract,
  weivel_standard_library_made,
  weivel_standard_contract,
  weivel_standard_library,
  weivel_standard_mirror_list,
  weivel_standard_service_refusal,
  weivel_standard_setting_value,
  weivel_standard_setting,
  weivel_standard_settings,
  weivel_standard_setting_answer,
  weivel_standard_settings_file,
  weivel_standard_config,
  weivel_standard_secret,
  weivel_standard_secrets,
  weivel_standard_paths,
  weivel_standard_log,
  weivel_standard_scope_service,
  weivel_standard_scope,
  weivel_standard_scopes,
  weivel_standard_host_library,
  weivel_standard_host_plugin,
  weivel_standard_host_plan,
  weivel_standard_host_outcome,
  weivel_standard_host_join,
  weivel_standard_host_joined,
  weivel_standard_host_next,
  weivel_standard_host,
  weivel_standard_value,
  weivel_standard_entry,
  weivel_standard_value_tree,
  weivel_standard_event,
  weivel_standard_event_listener,
  weivel_standard_events,
  weivel_standard_event_bus_options,
  weivel_standard_host_export,
  weivel_standard_host_import,
  weivel_standard_wire_header,
  weivel_standard_wire_buffer,
  weivel_standard_wire_limits,
  weivel_standard_wire_handles,
  weivel_standard_wire_staged_references,
  weivel_standard_wire_session,
  weivel_standard_wire_driver_capability,
  weivel_standard_wire_driver_callbacks,
  weivel_standard_wire_driver_options,
  weivel_standard_wire_engine_area,
  weivel_standard_wire_engine_bounds,
  weivel_standard_wire_engine_options,
  weivel_standard_wire_engine_opening,
  weivel_standard_wire_engine_provider,
  weivel_standard_wire_engine_adoption,
  weivel_standard_wire_engine_functions,
  weivel_standard_wire_pool_job,
  weivel_standard_wire_pool_options,
  weivel_standard_wire_pool_functions,
  weivel_standard_wire_pump_options,
  weivel_standard_wire_pump_functions,
} as const;

export type StandardStructName = keyof typeof standardStructs;

export function standardSizeOf(name: StandardStructName): number {
  return koffi.sizeof(standardStructs[name]);
}

const status = "int";
const bytes = "const void *";
const pointerOut = koffi.out(koffi.pointer(pointer));

function pointerTo(name: StandardStructName): KoffiType {
  return koffi.pointer(standardStructs[name]);
}

type Signature = [result: TypeSpec, parameters: TypeSpec[]];

const standardSignatures = {
  weivel_standard_refusal_release: ["void", [pointerTo("weivel_standard_refusal")]],
  weivel_standard_manifest_view: [pointer, [pointer]],
  weivel_standard_manifest_language: [text, [pointer]],
  weivel_standard_manifest_release: ["void", [pointer]],
  weivel_standard_validation_release: ["void", [pointerTo("weivel_standard_validation")]],
  weivel_standard_load_manifest: [
    status,
    [bytes, count, pointerTo("weivel_standard_validation_options"), pointerOut, pointerTo("weivel_standard_validation")],
  ],
  weivel_standard_discover: [
    status,
    [text, pointerTo("weivel_standard_validation_options"), pointerTo("weivel_standard_discovery")],
  ],
  weivel_standard_discovery_release: ["void", [pointerTo("weivel_standard_discovery")]],
  weivel_standard_identity_parse: [
    status,
    [bytes, count, pointerTo("weivel_standard_identity"), pointerTo("weivel_standard_refusal")],
  ],
  weivel_standard_identity_release: ["void", [pointerTo("weivel_standard_identity")]],
  weivel_standard_identity_compare: ["int", [pointerTo("weivel_standard_identity"), pointerTo("weivel_standard_identity")]],
  weivel_standard_read_library: [
    status,
    [bytes, count, pointerTo("weivel_standard_library"), pointerTo("weivel_standard_refusal")],
  ],
  weivel_standard_library_release: ["void", [pointerTo("weivel_standard_library")]],
  weivel_standard_read_mirrors: [
    status,
    [bytes, count, pointerTo("weivel_standard_mirror_list"), pointerTo("weivel_standard_refusal")],
  ],
  weivel_standard_load_mirrors: [
    status,
    [text, pointerTo("weivel_standard_mirror_list"), pointerTo("weivel_standard_refusal")],
  ],
  weivel_standard_mirror_list_release: ["void", [pointerTo("weivel_standard_mirror_list")]],
  weivel_standard_mirror_expand: [status, [text, text, pointerOut, pointerTo("weivel_standard_refusal")]],
  weivel_standard_text_release: ["void", [pointer]],
  weivel_standard_service_config: [text, []],
  weivel_standard_service_secrets: [text, []],
  weivel_standard_service_paths: [text, []],
  weivel_standard_service_log: [text, []],
  weivel_standard_service_scope: [text, []],
  weivel_standard_service_host: [text, []],
  weivel_standard_service_events: [text, []],
  weivel_standard_config_description: [pointer, []],
  weivel_standard_secrets_description: [pointer, []],
  weivel_standard_paths_description: [pointer, []],
  weivel_standard_log_description: [pointer, []],
  weivel_standard_events_description: [pointer, []],
  weivel_standard_sha256: ["void", [bytes, count, "uint8_t *"]],
  weivel_standard_sha256_hex: ["void", [bytes, count, "char *"]],
  weivel_standard_is_sha256_hex: ["int", [text]],
  weivel_standard_verify_download: [status, [bytes, count, text, pointerTo("weivel_standard_refusal")]],
  weivel_standard_description_check: [status, [pointer, pointerTo("weivel_standard_refusal")]],
  weivel_standard_read_contracts: [status, [bytes, count, pointerOut, pointerTo("weivel_standard_refusal")]],
  weivel_standard_contract_named: [pointer, [pointer, text]],
  weivel_standard_contracts_all: [pointer, [pointer, koffi.out(koffi.pointer(count))]],
  weivel_standard_contracts_release: ["void", [pointer]],
  weivel_standard_library_check: [
    status,
    [pointerTo("weivel_standard_library"), pointer, pointerTo("weivel_standard_refusal")],
  ],
  weivel_standard_library_check_tables: [
    status,
    [pointerTo("weivel_standard_library"), pointer, koffi.pointer(pointer), count, pointerTo("weivel_standard_refusal")],
  ],
  weivel_standard_event_bus_create: [status, [pointerTo("weivel_standard_event_bus_options"), pointerOut]],
  weivel_standard_event_bus_open: [status, [pointer, text, koffi.pointer(coreStructs.weivel_event_declarations), pointerOut]],
  weivel_standard_event_bus_close: [status, [pointer, pointer]],
  weivel_standard_event_bus_forget: [status, [pointer, pointer]],
  weivel_standard_event_bus_deliver: [status, [pointer]],
  weivel_standard_event_bus_destroy: ["void", [pointer]],
  weivel_standard_wire_engine_api: [pointer, ["uint32_t"]],
  weivel_standard_wire_pump_api: [pointer, ["uint32_t"]],
  weivel_standard_wire_pool_api: [pointer, ["uint32_t"]],
  weivel_standard_calls_make: [status, [pointer, pointer, pointerOut]],
  weivel_standard_calls_release: ["void", [pointer]],
} as const satisfies Record<string, Signature>;

export type StandardFunctionName = keyof typeof standardSignatures;

export type StandardFunctions = Record<StandardFunctionName, (...parameters: unknown[]) => unknown>;

export const standardFunctionNames = Object.keys(standardSignatures) as StandardFunctionName[];

/**
 * What the standard's headers declare and this layer leaves unbound.
 *
 * @remarks `weivel_standard_read_manifest` converts without validating, so a host reading through it could hand the
 * core a manifest that skipped validation; `weivel_standard_validate` answers exactly the validation
 * `weivel_standard_load_manifest` answers beside the manifest; the JSON reader would carry JSON across the C boundary.
 * The wire's codec, transport, driver, calls and closures are the engine's own: this layer reaches the engine, its pump
 * and its pool through the tables their `_api` functions answer, and hands those to the addon.
 */
export const unboundStandardFunctionNames = [
  "weivel_standard_read_manifest",
  "weivel_standard_validate",
  "weivel_json_parse",
  "weivel_json_free",
  "weivel_json_kind_of",
  "weivel_json_object_get",
  "weivel_json_object_size",
  "weivel_json_object_key_at",
  "weivel_json_object_value_at",
  "weivel_json_array_length",
  "weivel_json_array_at",
  "weivel_json_as_string",
  "weivel_json_string_length",
  "weivel_json_as_bool",
  "weivel_json_as_int64",
  "weivel_json_as_double",
  "weivel_standard_calls_invoke",
  "weivel_standard_closures_make",
  "weivel_standard_closures_release",
  "weivel_standard_wire_accept",
  "weivel_standard_wire_answer_is_held",
  "weivel_standard_wire_buffer_release",
  "weivel_standard_wire_connect",
  "weivel_standard_wire_connection_close",
  "weivel_standard_wire_connection_retain",
  "weivel_standard_wire_contract_description",
  "weivel_standard_wire_contract_make",
  "weivel_standard_wire_contract_nested",
  "weivel_standard_wire_contract_reaches_definitions",
  "weivel_standard_wire_contract_release",
  "weivel_standard_wire_decode",
  "weivel_standard_wire_descriptions_equal",
  "weivel_standard_wire_driver_accepted",
  "weivel_standard_wire_driver_api",
  "weivel_standard_wire_driver_connect",
  "weivel_standard_wire_driver_create",
  "weivel_standard_wire_driver_destroy",
  "weivel_standard_wire_driver_end",
  "weivel_standard_wire_driver_engine",
  "weivel_standard_wire_driver_listen",
  "weivel_standard_wire_driver_stop_connecting",
  "weivel_standard_wire_encode",
  "weivel_standard_wire_fingerprint",
  "weivel_standard_wire_frame_begin",
  "weivel_standard_wire_frame_end",
  "weivel_standard_wire_frame_parse",
  "weivel_standard_wire_handshake",
  "weivel_standard_wire_interrupt",
  "weivel_standard_wire_listen",
  "weivel_standard_wire_listener_close",
  "weivel_standard_wire_listener_interrupt",
  "weivel_standard_wire_listener_retain",
  "weivel_standard_wire_offered",
  "weivel_standard_wire_operation_borrows",
  "weivel_standard_wire_operation_crosses",
  "weivel_standard_wire_operation_releases_a_held_answer",
  "weivel_standard_wire_read_frame",
  "weivel_standard_wire_stage",
  "weivel_standard_wire_storage_release",
  "weivel_standard_wire_unstage",
  "weivel_standard_wire_write_frame",
] as const;

export function bindStandardFunctions(library: koffi.IKoffiLib): StandardFunctions {
  const bound: Partial<StandardFunctions> = {};
  for (const name of standardFunctionNames) {
    const [result, parameters] = standardSignatures[name] as Signature;
    bound[name] = library.func(name, result, parameters) as (...parameters: unknown[]) => unknown;
  }
  return bound as StandardFunctions;
}
