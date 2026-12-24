import type { Bound, Choice, RefusalCode } from "./constants.js";
import { sizeOf } from "./declarations.js";
import { optionalTextForC, textForC } from "./text.js";

/** A refusal as the core answered it, every text copied out of the core's storage. */
export interface Refusal {
  readonly code: RefusalCode;
  readonly detail: string | null;
  readonly fix: string | null;
  /** What the refusal is about, as its code says; null when it names nothing. */
  readonly subject: string | null;
  readonly hasFix: boolean;
}

export interface NamedNumber {
  readonly name: string;
  readonly value: number;
}

export interface ServiceOffer {
  readonly id: string;
  readonly attributes?: readonly NamedNumber[];
}

export interface ServiceWant {
  readonly id: string;
  readonly provider?: string;
  readonly optional?: Choice;
  readonly degradable?: Choice;
  readonly constraints?: readonly NamedNumber[];
}

/** A weivel_contract as a value: a contract by its id, and a revision of it, from 1. */
export interface Contract {
  readonly id: string;
  readonly revision: number;
}

/** weivel_offers as a value: every contract offered, and whether that is everything a plugin could be given. */
export interface Offers {
  readonly contracts: readonly Contract[];
  readonly complete?: boolean;
  /** The run's other plugins that are active or still to come; the core offers what those provide that are not refused themselves. */
  readonly others?: readonly OtherPlugin[];
}

/** A weivel_other as a value: another plugin of the run, what it is offered itself, and whether it already runs. */
export interface OtherPlugin {
  readonly manifest: Manifest;
  readonly contracts: readonly Contract[];
  readonly active: boolean;
}

/** A weivel_manifest as a value; a field left out takes the header's default. */
export interface Manifest {
  readonly importName: string;
  readonly entry?: string;
  readonly targets?: readonly string[];
  readonly capabilities?: { readonly provides?: readonly string[]; readonly consumes?: readonly string[] };
  readonly services?: { readonly provides?: readonly ServiceOffer[]; readonly consumes?: readonly ServiceWant[] };
  readonly permissions?: readonly string[];
  readonly identity?: string;
  readonly events?: EventDeclarations;
  /** The contracts it was built with, each at the revision it was built with. */
  readonly contracts?: readonly Contract[];
}

/** The topics of the events a plugin publishes and subscribes to, as weivel_event_declarations holds them. */
export interface EventDeclarations {
  readonly publishes?: readonly string[];
  readonly subscribes?: readonly string[];
}

export interface ConstraintEntry {
  readonly constraintName: string;
  readonly attributeName: string;
  readonly bound: Bound;
}

/** weivel_core_options as a value; a field left out takes the header's default. */
export interface CoreOptions {
  readonly initialEventCapacity?: number;
  readonly minimumLogLevel?: number;
  readonly applications?: readonly string[];
  readonly wellKnownServices?: readonly string[];
  readonly constraintVocabulary?: readonly ConstraintEntry[];
}

/** weivel_want_options as a value; a field left out takes the header's default. */
export interface WantOptions {
  readonly timed?: Choice;
  readonly now?: number;
  readonly timeoutMillis?: number;
  readonly budgeted?: Choice;
  readonly budgetMillis?: number;
  readonly pollMillis?: number;
}

export interface QuarantineReason {
  readonly code?: RefusalCode;
  readonly detail: string;
  readonly fix: string;
}

/** A provider's answer to a capacity question: `attributes` for an attributes question, `serves` for a serve one. */
export interface CapacityAnswer {
  readonly request: bigint;
  readonly attributes?: readonly NamedNumber[];
  readonly serves?: Choice;
}

interface EncodedList<Item> {
  items: Item[] | null;
  count: number;
}

function encodeList<Value, Item>(values: readonly Value[] | undefined, encode: (value: Value) => Item): EncodedList<Item> {
  if (values === undefined || values.length === 0) {
    return { items: null, count: 0 };
  }
  return { items: values.map(encode), count: values.length };
}

export function encodeStrings(values: readonly string[] | undefined): EncodedList<string> {
  return encodeList(values, textForC);
}

function encodeNumbers(values: readonly NamedNumber[] | undefined) {
  return encodeList(values, (number) => ({ size: sizeOf("weivel_number"), name: textForC(number.name), value: number.value }));
}

function encodeOffer(offer: ServiceOffer) {
  return { size: sizeOf("weivel_service_offer"), id: textForC(offer.id), attributes: encodeNumbers(offer.attributes) };
}

function encodeWant(want: ServiceWant) {
  return {
    size: sizeOf("weivel_service_want"),
    id: textForC(want.id),
    provider: optionalTextForC(want.provider),
    optional: want.optional ?? 0,
    degradable: want.degradable ?? 0,
    constraints: encodeNumbers(want.constraints),
  };
}

export function encodeManifest(manifest: Manifest) {
  return {
    size: sizeOf("weivel_manifest"),
    import_name: textForC(manifest.importName),
    entry: optionalTextForC(manifest.entry),
    targets: encodeStrings(manifest.targets),
    capabilities: {
      provides: encodeStrings(manifest.capabilities?.provides),
      consumes: encodeStrings(manifest.capabilities?.consumes),
    },
    services: {
      provides: encodeList(manifest.services?.provides, encodeOffer),
      consumes: encodeList(manifest.services?.consumes, encodeWant),
    },
    permissions: encodeStrings(manifest.permissions),
    identity: optionalTextForC(manifest.identity),
    events: encodeEventDeclarations(manifest.events),
    contracts: encodeList(manifest.contracts, encodeContract),
  };
}

function encodeContract(contract: Contract) {
  return { size: sizeOf("weivel_contract"), id: textForC(contract.id), revision: contract.revision };
}

function encodeOther(other: OtherPlugin) {
  return {
    size: sizeOf("weivel_other"),
    manifest: [encodeManifest(other.manifest)],
    contracts: encodeList(other.contracts, encodeContract),
    active: other.active ? 1 : 0,
  };
}

export function encodeOffers(offers: Offers) {
  return {
    size: sizeOf("weivel_offers"),
    contracts: encodeList(offers.contracts, encodeContract),
    complete: offers.complete === true ? 1 : 0,
    others: encodeList(offers.others, encodeOther),
  };
}

export function encodeEventDeclarations(events: EventDeclarations | undefined) {
  return { publishes: encodeStrings(events?.publishes), subscribes: encodeStrings(events?.subscribes) };
}

function encodeConstraintEntry(entry: ConstraintEntry) {
  return {
    size: sizeOf("weivel_constraint_entry"),
    constraint_name: textForC(entry.constraintName),
    attribute_name: textForC(entry.attributeName),
    bound: entry.bound,
  };
}

export function encodeCoreOptions(options: CoreOptions) {
  return {
    size: sizeOf("weivel_core_options"),
    initial_event_capacity: options.initialEventCapacity ?? 0,
    minimum_log_level: options.minimumLogLevel ?? 0,
    applications: encodeStrings(options.applications),
    well_known_services: encodeStrings(options.wellKnownServices),
    constraint_vocabulary: encodeList(options.constraintVocabulary, encodeConstraintEntry),
  };
}

export function encodeWantOptions(options: WantOptions) {
  return {
    size: sizeOf("weivel_want_options"),
    timed: options.timed ?? 0,
    now: options.now ?? 0,
    timeout_millis: options.timeoutMillis ?? 0,
    budgeted: options.budgeted ?? 0,
    budget_millis: options.budgetMillis ?? 0,
    poll_millis: options.pollMillis ?? 0,
  };
}

export function encodePluginOptions(payload: bigint) {
  return { size: sizeOf("weivel_plugin_options"), payload };
}

export function encodeQuarantineReason(reason: QuarantineReason) {
  return { size: sizeOf("weivel_quarantine_reason"), code: reason.code ?? 0, detail: textForC(reason.detail), fix: textForC(reason.fix) };
}

export function encodeCapacity(answer: CapacityAnswer) {
  return {
    size: sizeOf("weivel_capacity"),
    request: answer.request,
    attributes: encodeNumbers(answer.attributes),
    serves: answer.serves ?? 0,
  };
}
