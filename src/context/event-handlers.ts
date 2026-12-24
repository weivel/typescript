import {
  CapabilityChange,
  Change,
  ReachKind,
  type CapabilityEvent,
  type CoreEvent,
  type HoldingsReleasedEvent,
  type ReachRefusedEvent,
  type RevokedEvent,
  type WantSettledEvent,
  type WatchEvent,
} from "../core/index.js";
import { answerCapacity } from "./capacity.js";
import { RefusalError } from "./refusal.js";
import { releaseHolding } from "./services.js";
import { type ContextState } from "./state.js";

/**
 * Settles a want the core settled: with the provider's object, or rejected with the core's refusal; one of a withheld
 * service with nothing, whatever the core settled it with.
 *
 * @implNote A registration the layer holds no object for is a defect of the layer, not a refusal of the core's, so it
 * goes to the error sink and the want is rejected with that same error, which carries no refusal.
 */
function settleWant(state: ContextState, event: WantSettledEvent): void {
  const pending = state.wants.lookup(event.want);
  if (pending === undefined) {
    return;
  }
  state.dropWant(event.want);
  if (state.withholds(event.plugin, pending.id)) {
    pending.resolve(undefined);
    return;
  }
  if (event.implementation === 0n) {
    pending.reject(new RefusalError(event.refusal));
    return;
  }
  const offered = state.services.lookup(event.implementation);
  if (offered === undefined) {
    const defect = new Error(`The core settled a want for ${pending.id} with a registration this layer holds no object for.`);
    state.core.reportListenerError(defect, event);
    pending.reject(defect);
    return;
  }
  state.hold(event.plugin, event.implementation, ReachKind.Service, offered);
  if (event.degraded) {
    state.emit(event.plugin, { kind: "degraded", id: pending.id, refusal: event.refusal });
  }
  pending.resolve(state.objectFor(offered, event.plugin));
}

function hearService(state: ContextState, event: WatchEvent): void {
  const watching = state.watches.lookup(event.watch);
  if (watching === undefined || state.withholds(event.plugin, watching.id)) {
    return;
  }
  if (event.change === Change.Registered) {
    const offered = state.services.lookup(event.implementation);
    if (offered !== undefined) {
      state.hold(event.plugin, event.implementation, ReachKind.Service, offered);
      state.notify(() => watching.listener(state.objectFor(offered, event.plugin), "register"), event);
    }
  } else if (event.change === Change.Unregistered) {
    state.notify(() => watching.listener(undefined, "unregister"), event);
  }
}

function hearCapability(state: ContextState, event: CapabilityEvent): void {
  const watching = state.watches.lookup(event.watch);
  const offered = state.implementations.lookup(event.implementation);
  if (watching === undefined || offered === undefined) {
    return;
  }
  if (event.change === CapabilityChange.Provided) {
    state.hold(event.plugin, event.implementation, ReachKind.Capability, offered);
    state.notify(() => watching.listener(offered.object, "provide"), event);
  } else if (event.change === CapabilityChange.Withdrawn) {
    state.notify(() => watching.listener(offered.object, "withdraw"), event);
  }
}

function nothingToRelease(): void {}

/**
 * Releases the holding the core counted for a plugin answered nothing under a withheld id, which has nothing to release
 * itself, though the core waits for it where the registration awaits releases.
 */
function releaseWithheld(state: ContextState, event: RevokedEvent): void {
  const offered = state.services.lookup(event.implementation);
  if (offered?.awaitsReleases === true && state.withholds(event.plugin, offered.id)) {
    state.keepRevokedHolding(event.plugin, event.implementation);
    releaseHolding(state, event.plugin, event.implementation);
  }
}

/**
 * Drops the holding a revocation names and tells its holder, handing it the release of a holding the core keeps past
 * the revocation.
 */
function revoke(state: ContextState, event: RevokedEvent): void {
  const held = state.holdings.lookup(event.plugin, event.implementation);
  state.holdings.apply(event);
  if (held === undefined) {
    releaseWithheld(state, event);
    return;
  }
  let release = nothingToRelease;
  if (held.awaitsReleases) {
    state.keepRevokedHolding(event.plugin, event.implementation);
    release = () => releaseHolding(state, event.plugin, event.implementation);
  }
  state.emit(event.plugin, { kind: "revoked", reach: held.reach, id: held.id, implementation: held.implementation, release });
}

/** Tells a registration's owner every holding of it has ended; an owner released or forgotten since was dropped. */
function handOnHoldingsReleased(state: ContextState, event: HoldingsReleasedEvent): void {
  const awaiting = state.awaitingReleases.lookup(event.registration);
  if (awaiting === undefined) {
    return;
  }
  state.awaitingReleases.drop(event.registration);
  state.notify(awaiting.released, event);
}

function reportReachRefused(state: ContextState, event: ReachRefusedEvent): void {
  state.emit(event.plugin, { kind: "reach-refused", reach: event.reachKind, id: event.id, refusal: event.refusal });
}

/**
 * Acts on one event the core reported; a log or a refusal belongs to the host, which hears every event itself. An
 * event drained before the context of the plugin it names was made is left alone, since the handle may then have
 * stood for another plugin; a capacity question names its consumer, and is answered by the registration's owner.
 */
export function handleEvent(state: ContextState, event: CoreEvent): void {
  if ("plugin" in event && event.kind !== "capacity-wanted" && state.precedesContextOf(event.plugin, event)) {
    return;
  }
  switch (event.kind) {
    case "want-settled":
      settleWant(state, event);
      return;
    case "watch":
      hearService(state, event);
      return;
    case "capability":
      hearCapability(state, event);
      return;
    case "revoked":
      revoke(state, event);
      return;
    case "reach-refused":
      reportReachRefused(state, event);
      return;
    case "capacity-wanted":
      answerCapacity(state, event);
      return;
    case "holdings-released":
      handOnHoldingsReleased(state, event);
      return;
    default:
      return;
  }
}
