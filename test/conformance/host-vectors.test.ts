import { describe, it } from "vitest";
import { readLayerVector } from "../../src/conformance/index.ts";
import { hostTestTimeout, judgeHostVector } from "../program/world.ts";
import { layerVectorDirectory } from "./kit.ts";

/** Runs the kit's vector in process against `stub-host` and judges it as the kit's `docs/vectors/layer/host.md` states. */
function judge(id: string): Promise<void> {
  return judgeHostVector(readLayerVector(layerVectorDirectory, id));
}

describe("host/a-library-declaring-a-scope-service-id-makes-the-scope-unofferable", () => {
  it("runs as the vector states", () => judge("host/a-library-declaring-a-scope-service-id-makes-the-scope-unofferable"), hostTestTimeout);
});

describe("host/a-library-declaring-a-standard-id-makes-the-scope-unofferable", () => {
  it("runs as the vector states", () => judge("host/a-library-declaring-a-standard-id-makes-the-scope-unofferable"), hostTestTimeout);
});

describe("host/a-malformed-next-ends-the-run", () => {
  it("runs as the vector states", () => judge("host/a-malformed-next-ends-the-run"), hostTestTimeout);
});

describe("host/a-malformed-plan-loads-none-of-its-libraries", () => {
  it("runs as the vector states", () => judge("host/a-malformed-plan-loads-none-of-its-libraries"), hostTestTimeout);
});

describe("host/a-method-of-a-service-no-plugin-registered-reaches-finished-as-a-failure", () => {
  it("runs as the vector states", () => judge("host/a-method-of-a-service-no-plugin-registered-reaches-finished-as-a-failure"), hostTestTimeout);
});

describe("host/a-method-run-whose-plugin-was-not-activated-reaches-finished-as-a-failure", () => {
  it("runs as the vector states", () => judge("host/a-method-run-whose-plugin-was-not-activated-reaches-finished-as-a-failure"), hostTestTimeout);
});

describe("host/a-method-the-service-does-not-offer-reaches-finished-as-a-failure", () => {
  it("runs as the vector states", () => judge("host/a-method-the-service-does-not-offer-reaches-finished-as-a-failure"), hostTestTimeout);
});

describe("host/a-null-scope-service-list-beside-a-count-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-null-scope-service-list-beside-a-count-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-plan-library-that-will-not-load-still-stops", () => {
  it("runs as the vector states", () => judge("host/a-plan-library-that-will-not-load-still-stops"), hostTestTimeout);
});

describe("host/a-plan-naming-a-method-without-a-service-is-malformed", () => {
  it("runs as the vector states", () => judge("host/a-plan-naming-a-method-without-a-service-is-malformed"), hostTestTimeout);
});

describe("host/a-plan-naming-a-service-without-a-method-is-malformed", () => {
  it("runs as the vector states", () => judge("host/a-plan-naming-a-service-without-a-method-is-malformed"), hostTestTimeout);
});

describe("host/a-plan-naming-an-empty-service-is-malformed", () => {
  it("runs as the vector states", () => judge("host/a-plan-naming-an-empty-service-is-malformed"), hostTestTimeout);
});

describe("host/a-plugin-given-no-scope-service-cannot-resolve-it", () => {
  it("runs as the vector states", () => judge("host/a-plugin-given-no-scope-service-cannot-resolve-it"), hostTestTimeout);
});

describe("host/a-plugin-is-offered-no-scope-or-host-service", () => {
  it("runs as the vector states", () => judge("host/a-plugin-is-offered-no-scope-or-host-service"), hostTestTimeout);
});

describe("host/a-plugin-reads-its-own-scoped-config", () => {
  it("runs as the vector states", () => judge("host/a-plugin-reads-its-own-scoped-config"), hostTestTimeout);
});

describe("host/a-plugin-without-a-scope-is-offered-nothing", () => {
  it("runs as the vector states", () => judge("host/a-plugin-without-a-scope-is-offered-nothing"), hostTestTimeout);
});

describe("host/a-refused-scope-quarantines-that-plugin-alone", () => {
  it("runs as the vector states", () => judge("host/a-refused-scope-quarantines-that-plugin-alone"), hostTestTimeout);
});

describe("host/a-refused-scope-withdraws-the-services-it-already-offered", () => {
  it("runs as the vector states", () => judge("host/a-refused-scope-withdraws-the-services-it-already-offered"), hostTestTimeout);
});

describe("host/a-refused-start-calls-nothing-else", () => {
  it("runs as the vector states", () => judge("host/a-refused-start-calls-nothing-else"), hostTestTimeout);
});

describe("host/a-refused-started-still-stops", () => {
  it("runs as the vector states", () => judge("host/a-refused-started-still-stops"), hostTestTimeout);
});

describe("host/a-refused-tick-still-stops", () => {
  it("runs as the vector states", () => judge("host/a-refused-tick-still-stops"), hostTestTimeout);
});

describe("host/a-scope-leaving-its-list-empty-offers-the-four-alone", () => {
  it("runs as the vector states", () => judge("host/a-scope-leaving-its-list-empty-offers-the-four-alone"), hostTestTimeout);
});

describe("host/a-scope-service-answers-its-own-plugin-after-another-scope-opened", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-answers-its-own-plugin-after-another-scope-opened"), hostTestTimeout);
});

describe("host/a-scope-service-answers-its-plugins-name", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-answers-its-plugins-name"), hostTestTimeout);
});

describe("host/a-scope-service-id-given-twice-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-id-given-twice-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-scope-service-under-a-null-id-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-under-a-null-id-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-scope-service-under-a-standard-id-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-under-a-standard-id-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-scope-service-under-a-withheld-standard-id-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-under-a-withheld-standard-id-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-scope-service-under-an-empty-id-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-under-an-empty-id-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-scope-service-under-an-id-another-plugin-provides-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-under-an-id-another-plugin-provides-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-scope-service-whose-description-breaks-only-a-convention-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-whose-description-breaks-only-a-convention-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-scope-service-whose-description-fails-the-check-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-whose-description-fails-the-check-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-scope-service-with-a-null-definition-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-with-a-null-definition-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-scope-service-without-a-description-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-without-a-description-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-service-another-plugin-provides-reaches-finished-as-a-failure", () => {
  it("runs as the vector states", () => judge("host/a-service-another-plugin-provides-reaches-finished-as-a-failure"), hostTestTimeout);
});

describe("host/a-stop-request-during-activation-waits-for-started", () => {
  it("runs as the vector states", () => judge("host/a-stop-request-during-activation-waits-for-started"), hostTestTimeout);
});

describe("host/a-stop-request-during-an-action-waits-for-finished", () => {
  it("runs as the vector states", () => judge("host/a-stop-request-during-an-action-waits-for-finished"), hostTestTimeout);
});

describe("host/a-stop-request-stops-cleanly-while-a-tick-waits", () => {
  it("runs as the vector states", () => judge("host/a-stop-request-stops-cleanly-while-a-tick-waits"), hostTestTimeout);
});

describe("host/a-throwing-action-reaches-finished-as-a-failure", () => {
  it("runs as the vector states", () => judge("host/a-throwing-action-reaches-finished-as-a-failure"), hostTestTimeout);
});

describe("host/a-throwing-method-reaches-finished-as-a-failure", () => {
  it("runs as the vector states", () => judge("host/a-throwing-method-reaches-finished-as-a-failure"), hostTestTimeout);
});

describe("host/an-action-answering-nothing-reaches-finished-as-none", () => {
  it("runs as the vector states", () => judge("host/an-action-answering-nothing-reaches-finished-as-none"), hostTestTimeout);
});

describe("host/an-action-calls-a-method-of-a-service-its-plugin-provides", () => {
  it("runs as the vector states", () => judge("host/an-action-calls-a-method-of-a-service-its-plugin-provides"), hostTestTimeout);
});

describe("host/an-action-named-alone-runs-the-entrys-action-beside-a-provided-service", () => {
  it("runs as the vector states", () => judge("host/an-action-named-alone-runs-the-entrys-action-beside-a-provided-service"), hostTestTimeout);
});

describe("host/an-action-runs-and-its-result-reaches-finished", () => {
  it("runs as the vector states", () => judge("host/an-action-runs-and-its-result-reaches-finished"), hostTestTimeout);
});

describe("host/an-activation-that-throws-is-told-as-failed", () => {
  it("runs as the vector states", () => judge("host/an-activation-that-throws-is-told-as-failed"), hostTestTimeout);
});

describe("host/an-unreadable-manifest-is-refused-and-the-rest-activate", () => {
  it("runs as the vector states", () => judge("host/an-unreadable-manifest-is-refused-and-the-rest-activate"), hostTestTimeout);
});

describe("host/contract/a-capability-no-loaded-library-publishes-is-provided-unchecked", () => {
  it("runs as the vector states", () => judge("host/contract/a-capability-no-loaded-library-publishes-is-provided-unchecked"), hostTestTimeout);
});

describe("host/contract/an-implementation-lacking-only-an-appended-operation-is-accepted", () => {
  it("runs as the vector states", () => judge("host/contract/an-implementation-lacking-only-an-appended-operation-is-accepted"), hostTestTimeout);
});

describe("host/contract/an-implementation-lacking-next-is-refused-at-provide", () => {
  it("runs as the vector states", () => judge("host/contract/an-implementation-lacking-next-is-refused-at-provide"), hostTestTimeout);
});

describe("host/contract/an-implementation-missing-an-operation-is-refused-at-provide", () => {
  it("runs as the vector states", () => judge("host/contract/an-implementation-missing-an-operation-is-refused-at-provide"), hostTestTimeout);
});

describe("host/contract/an-implementation-offering-every-operation-is-accepted", () => {
  it("runs as the vector states", () => judge("host/contract/an-implementation-offering-every-operation-is-accepted"), hostTestTimeout);
});

describe("host/contract/an-implementation-offering-more-than-the-contract-is-accepted", () => {
  it("runs as the vector states", () => judge("host/contract/an-implementation-offering-more-than-the-contract-is-accepted"), hostTestTimeout);
});

describe("host/contract/the-first-missing-operation-the-description-lists-is-named", () => {
  it("runs as the vector states", () => judge("host/contract/the-first-missing-operation-the-description-lists-is-named"), hostTestTimeout);
});

describe("host/supports/a-plugin-built-with-a-contract-nobody-offers-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-built-with-a-contract-nobody-offers-is-refused"), hostTestTimeout);
});

describe("host/supports/a-plugin-built-with-a-later-revision-of-its-language-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-built-with-a-later-revision-of-its-language-is-refused"), hostTestTimeout);
});

describe("host/supports/a-plugin-built-with-the-revisions-offered-activates", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-built-with-the-revisions-offered-activates"), hostTestTimeout);
});

describe("host/supports/a-plugin-needing-a-later-revision-of-a-scope-service-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-needing-a-later-revision-of-a-scope-service-is-refused"), hostTestTimeout);
});

describe("host/supports/a-plugin-needing-a-later-revision-of-its-further-service-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-needing-a-later-revision-of-its-further-service-is-refused"), hostTestTimeout);
});

describe("host/supports/an-optional-service-at-an-earlier-revision-is-absent", () => {
  it("runs as the vector states", () => judge("host/supports/an-optional-service-at-an-earlier-revision-is-absent"), hostTestTimeout);
});

describe("host/supports/an-optional-service-nobody-offers-is-absent", () => {
  it("runs as the vector states", () => judge("host/supports/an-optional-service-nobody-offers-is-absent"), hostTestTimeout);
});

describe("host/supports/a-plugin-needing-a-host-only-service-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-needing-a-host-only-service-is-refused"), hostTestTimeout);
});

describe("host/supports/a-host-only-service-is-absent-for-a-plugin-wishing-for-it", () => {
  it("runs as the vector states", () => judge("host/supports/a-host-only-service-is-absent-for-a-plugin-wishing-for-it"), hostTestTimeout);
});

describe("host/supports/a-host-only-service-loads-after-a-library-serving-plugins-its-id", () => {
  it("runs as the vector states", () => judge("host/supports/a-host-only-service-loads-after-a-library-serving-plugins-its-id"), hostTestTimeout);
});

describe("host/supports/a-host-only-service-loads-before-a-library-serving-plugins-its-id", () => {
  it("runs as the vector states", () => judge("host/supports/a-host-only-service-loads-before-a-library-serving-plugins-its-id"), hostTestTimeout);
});

describe("host/supports/a-plugin-before-a-provider-that-lacks-its-own-need-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-before-a-provider-that-lacks-its-own-need-is-refused"), hostTestTimeout);
});

describe("host/supports/a-plugin-after-a-provider-that-lacks-its-own-need-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-after-a-provider-that-lacks-its-own-need-is-refused"), hostTestTimeout);
});

describe("host/supports/a-plugin-listed-twice-still-provides-what-another-needs", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-listed-twice-still-provides-what-another-needs"), hostTestTimeout);
});

describe("host/a-scope-service-under-an-id-a-later-plugin-provides-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/a-scope-service-under-an-id-a-later-plugin-provides-refuses-its-plugin"), hostTestTimeout);
});

describe("host/a-plugin-providing-a-foreign-id-is-refused-and-costs-no-other-its-scope", () => {
  it("runs as the vector states", () => judge("host/a-plugin-providing-a-foreign-id-is-refused-and-costs-no-other-its-scope"), hostTestTimeout);
});

describe("host/supports/a-plugin-needing-a-service-nobody-offers-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-needing-a-service-nobody-offers-is-refused"), hostTestTimeout);
});

describe("host/supports/a-plugin-needing-a-service-offered-only-under-its-next-contract-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-needing-a-service-offered-only-under-its-next-contract-is-refused"), hostTestTimeout);
});

describe("host/supports/a-plugin-needing-a-service-a-later-plugin-provides-activates", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-needing-a-service-a-later-plugin-provides-activates"), hostTestTimeout);
});

describe("host/supports/a-plugin-needing-a-later-revision-of-another-plugins-service-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-needing-a-later-revision-of-another-plugins-service-is-refused"), hostTestTimeout);
});

describe("host/supports/a-plugin-needing-a-service-of-a-refused-plugin-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-needing-a-service-of-a-refused-plugin-is-refused"), hostTestTimeout);
});

describe("host/supports/a-plugin-needing-a-later-revision-of-a-librarys-service-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-needing-a-later-revision-of-a-librarys-service-is-refused"), hostTestTimeout);
});

describe("host/supports/a-plugin-needing-a-later-revision-of-its-events-is-refused", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-needing-a-later-revision-of-its-events-is-refused"), hostTestTimeout);
});

describe("host/supports/a-plugin-wishing-for-a-later-revision-of-a-librarys-service-runs-without-it", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-wishing-for-a-later-revision-of-a-librarys-service-runs-without-it"), hostTestTimeout);
});

describe("host/supports/a-plugin-wishing-for-a-later-revision-of-its-events-runs-without-them", () => {
  it("runs as the vector states", () => judge("host/supports/a-plugin-wishing-for-a-later-revision-of-its-events-runs-without-them"), hostTestTimeout);
});

describe("host/supports/a-scope-service-stating-no-revision-refuses-the-plugin", () => {
  it("runs as the vector states", () => judge("host/supports/a-scope-service-stating-no-revision-refuses-the-plugin"), hostTestTimeout);
});

describe("host/events/a-full-queue-drops-its-oldest-and-the-next-event-counts-them", () => {
  it("runs as the vector states", () => judge("host/events/a-full-queue-drops-its-oldest-and-the-next-event-counts-them"), hostTestTimeout);
});

describe("host/events/a-library-declaring-weivel-events-is-withheld-and-the-bus-answers", () => {
  it("runs as the vector states", () => judge("host/events/a-library-declaring-weivel-events-is-withheld-and-the-bus-answers"), hostTestTimeout);
});

describe("host/events/a-payload-is-heard-as-json", () => {
  it("runs as the vector states", () => judge("host/events/a-payload-is-heard-as-json"), hostTestTimeout);
});

describe("host/events/a-plugin-declaring-no-events-is-offered-none", () => {
  it("runs as the vector states", () => judge("host/events/a-plugin-declaring-no-events-is-offered-none"), hostTestTimeout);
});

describe("host/events/a-plugin-whose-activation-fails-hears-nothing", () => {
  it("runs as the vector states", () => judge("host/events/a-plugin-whose-activation-fails-hears-nothing"), hostTestTimeout);
});

describe("host/events/a-released-subscription-hears-nothing-more", () => {
  it("runs as the vector states", () => judge("host/events/a-released-subscription-hears-nothing-more"), hostTestTimeout);
});

describe("host/events/a-scope-answering-weivel-events-refuses-its-plugin", () => {
  it("runs as the vector states", () => judge("host/events/a-scope-answering-weivel-events-refuses-its-plugin"), hostTestTimeout);
});

describe("host/events/a-subscriber-activated-after-the-publish-hears-nothing", () => {
  it("runs as the vector states", () => judge("host/events/a-subscriber-activated-after-the-publish-hears-nothing"), hostTestTimeout);
});

describe("host/events/an-action-is-followed-by-one-delivery", () => {
  it("runs as the vector states", () => judge("host/events/an-action-is-followed-by-one-delivery"), hostTestTimeout);
});

describe("host/events/an-event-a-listener-publishes-is-heard-on-a-later-delivery", () => {
  it("runs as the vector states", () => judge("host/events/an-event-a-listener-publishes-is-heard-on-a-later-delivery"), hostTestTimeout);
});

describe("host/events/an-event-an-action-publishes-is-heard-before-finished", () => {
  it("runs as the vector states", () => judge("host/events/an-event-an-action-publishes-is-heard-before-finished"), hostTestTimeout);
});

describe("host/events/an-event-is-heard-once-the-activation-that-published-it-ended", () => {
  it("runs as the vector states", () => judge("host/events/an-event-is-heard-once-the-activation-that-published-it-ended"), hostTestTimeout);
});

describe("host/events/an-event-reaches-a-subscriber-with-its-publisher", () => {
  it("runs as the vector states", () => judge("host/events/an-event-reaches-a-subscriber-with-its-publisher"), hostTestTimeout);
});

describe("host/events/an-undeclared-publish-and-subscribe-are-refused-and-the-run-goes-on", () => {
  it("runs as the vector states", () => judge("host/events/an-undeclared-publish-and-subscribe-are-refused-and-the-run-goes-on"), hostTestTimeout);
});

describe("host/events/listeners-publishing-to-each-other-do-not-hold-back-a-tick", () => {
  it("runs as the vector states", () => judge("host/events/listeners-publishing-to-each-other-do-not-hold-back-a-tick"), hostTestTimeout);
});

describe("host/events/one-publishers-events-are-heard-in-the-order-published", () => {
  it("runs as the vector states", () => judge("host/events/one-publishers-events-are-heard-in-the-order-published"), hostTestTimeout);
});

describe("host/start-hands-its-arguments-and-activates-the-plan-in-order", () => {
  it("runs as the vector states", () => judge("host/start-hands-its-arguments-and-activates-the-plan-in-order"), hostTestTimeout);
});

describe("host/stop-answers-the-exit-code", () => {
  it("runs as the vector states", () => judge("host/stop-answers-the-exit-code"), hostTestTimeout);
});

describe("host/tick-is-called-at-each-time-it-answered", () => {
  it("runs as the vector states", () => judge("host/tick-is-called-at-each-time-it-answered"), hostTestTimeout);
});

describe("host/two-plugins-given-one-id-each-hear-their-own-name", () => {
  it("runs as the vector states", () => judge("host/two-plugins-given-one-id-each-hear-their-own-name"), hostTestTimeout);
});
