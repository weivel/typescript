import type { NativeValue } from "../host/index.js";

/** What one plugin of a `host` vector's `given.plugins` does: its activation's steps and the actions it offers. */
export interface HostVectorPlugin {
  readonly name: string;
  /** True when its manifest is not written, so the program cannot read it. */
  readonly unreadableManifest?: boolean;
  /** The ids its manifest consumes in place of `consumedServiceIds`. */
  readonly consumes?: readonly string[];
  readonly activate?: readonly Readonly<Record<string, unknown>>[];
  readonly actions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Each service id its manifest provides, to that service's methods by name, each written as an action is. */
  readonly provides?: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>>;
  /** Each capability id its manifest provides, to the operations its implementation offers, each written as an action is. */
  readonly implements?: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>>;
  /** Its manifest's `events`, as written. */
  readonly events?: { readonly publishes?: readonly string[]; readonly subscribes?: readonly string[] };
}

/** The ids a plugin of a `host` vector consumes unless it carries `consumes`. */
export const consumedServiceIds = ["weivel.config", "weivel.secrets", "weivel.paths", "weivel.log"] as const;

/** The id a plugin of a `host` vector consumes beside `consumedServiceIds` when it carries `events`. */
export const eventsServiceId = "weivel.events";

/** The ids a plugin of a `host` vector consumes: its own `consumes`, or the four, and `weivel.events` when it declares events. */
export function consumedServiceIdsOf(plugin: HostVectorPlugin): readonly string[] {
  return plugin.consumes ?? (plugin.events === undefined ? consumedServiceIds : [...consumedServiceIds, eventsServiceId]);
}

const stepKinds = ["log", "logSetting", "set", "absent", "callScoped", "waitFor", "pause", "throw", "provide", "subscribe", "publish", "release"] as const;
const actionKinds = ["echo", "answer", "throw"] as const;
const longestPauseMillis = 10_000;

function isText(value: unknown): boolean {
  return typeof value === "string" && value !== "";
}

/** A `subscribe` step: its topic, and only `quiet` and `onHear` beside it, each step of `onHear` of a known kind. */
function isSubscribeStep(step: Readonly<Record<string, unknown>>): boolean {
  const { subscribe, quiet, onHear, ...rest } = step;
  const stepsHeard = onHear === undefined || (Array.isArray(onHear) && onHear.every((heard) => typeof heard === "object" && heard !== null && isStepOfItsKind(heard)));
  return Object.keys(rest).length === 0 && isText(subscribe) && (quiet === undefined || quiet === true) && stepsHeard;
}

/** A `publish` step: its topic, and only `payload` and a `times` of at least one beside it. */
function isPublishStep(publish: unknown): boolean {
  if (typeof publish !== "object" || publish === null || Array.isArray(publish)) {
    return false;
  }
  const { topic, times } = publish as Readonly<Record<string, unknown>>;
  const onlyItsMembers = Object.keys(publish).every((key) => ["topic", "payload", "times"].includes(key));
  return onlyItsMembers && isText(topic) && (times === undefined || (Number.isInteger(times) && (times as number) >= 1));
}

function isStepOfItsKind(step: Readonly<Record<string, unknown>>): boolean {
  const keys = Object.keys(step);
  const kind = stepKinds.find((candidate) => keys.includes(candidate));
  if (kind === "subscribe") {
    return isSubscribeStep(step);
  }
  const expected = kind === "set" ? ["set", "to"] : [kind];
  if (kind === undefined || keys.length !== expected.length || !expected.every((key) => keys.includes(key!))) {
    return false;
  }
  if (kind === "publish") {
    return isPublishStep(step.publish);
  }
  if (kind === "release") {
    return isText(step.release);
  }
  if (kind === "waitFor") {
    return typeof step.waitFor === "string" && step.waitFor !== "";
  }
  if (kind === "provide" || kind === "callScoped") {
    return typeof step[kind] === "string" && step[kind] !== "";
  }
  if (kind === "pause") {
    return Number.isInteger(step.pause) && (step.pause as number) >= 1 && (step.pause as number) <= longestPauseMillis;
  }
  return true;
}

function isActionOfItsKind(action: Readonly<Record<string, unknown>>): boolean {
  const kinds = Object.keys(action).filter((key) => key !== "steps");
  const steps = action.steps;
  if (steps !== undefined && !(Array.isArray(steps) && steps.every((step) => typeof step === "object" && step !== null && isStepOfItsKind(step)))) {
    return false;
  }
  return kinds.length === 0 || (kinds.length === 1 && actionKinds.includes(kinds[0] as (typeof actionKinds)[number]));
}

/** @throws Error for a step or an action of a kind this driver does not know, or one holding more than its kind. */
function refuseUnknown(plugin: HostVectorPlugin): void {
  for (const step of plugin.activate ?? []) {
    if (!isStepOfItsKind(step)) {
      throw new Error(`${plugin.name}'s step ${JSON.stringify(step)} is of no kind this driver realises.`);
    }
  }
  for (const [name, action] of Object.entries(plugin.actions ?? {})) {
    if (!isActionOfItsKind(action)) {
      throw new Error(`${plugin.name}'s action ${name} ${JSON.stringify(action)} is of no kind this driver realises.`);
    }
  }
  for (const [id, methods] of [...Object.entries(plugin.provides ?? {}), ...Object.entries(plugin.implements ?? {})]) {
    for (const [name, method] of Object.entries(methods)) {
      if (!isActionOfItsKind(method)) {
        throw new Error(`${plugin.name}'s method ${name} of ${id} ${JSON.stringify(method)} is of no kind this driver realises.`);
      }
    }
  }
}

/**
 * The interpreter every generated entry carries: it realises the steps of the kit's `docs/vectors/layer/host.md`
 * through the services the program offers the plugin, each the definition `weivel.scope` answered, bound by its
 * description.
 */
const entryRuntime = String.raw`
import { existsSync } from "node:fs";
import { join } from "node:path";

const infoLevel = 3;
const pollMillis = 5;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const subscriptions = [];
let activeContext;

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function sleepNow(milliseconds) {
  Atomics.wait(sleeper, 0, 0, milliseconds);
}

async function waitFor(fileName, inListener) {
  const path = join(runDirectory, fileName);
  const startedAt = Date.now();
  while (!existsSync(path)) {
    if (Date.now() - startedAt > boundMillis) {
      throw new Error(fileName + " did not appear within " + boundMillis + " ms");
    }
    if (inListener) {
      sleepNow(pollMillis);
    } else {
      await sleep(pollMillis);
    }
  }
}

const settingKind = { text: 1, number: 2, boolean: 3 };

function service(context, id) {
  return context.services.get(context.service(id));
}

function settingText(answer) {
  if (typeof answer === "symbol" || answer.value.kind === 0) {
    return "none";
  }
  const value = answer.value;
  if (value.kind === settingKind.text) {
    return value.text ?? "";
  }
  if (value.kind === settingKind.number) {
    return String(value.number);
  }
  return value.boolean === 1 ? "true" : "false";
}

function settingOf(value) {
  if (typeof value === "string") {
    return { kind: settingKind.text, text: value, text_length: new TextEncoder().encode(value).length };
  }
  if (typeof value === "number") {
    return { kind: settingKind.number, number: value };
  }
  return { kind: settingKind.boolean, boolean: value ? 1 : 0 };
}

async function info(context, message) {
  await service(context, "weivel.log").write({ level: infoLevel, message });
}

async function callScoped(context, id) {
  const echo = service(context, id);
  if (echo === undefined) {
    await info(context, id + " absent");
    return;
  }
  await info(context, id + " answered " + (await echo.plugin_name()));
}

function events(context) {
  const offered = service(context, "weivel.events");
  if (offered === undefined) {
    throw new Error("no weivel.events was offered to this plugin");
  }
  return offered;
}

function refused(context, operation, topic) {
  return info(context, "refused " + operation + " " + context.manifest.importName + " " + topic);
}

function payloadText(payload) {
  return payload === undefined ? "none" : JSON.stringify(payload);
}

function hear(context, topic, step) {
  return (event) => {
    if (step.quiet !== true) {
      info(context, "heard " + context.manifest.importName + " " + event.topic + " from " + event.publisher + " " + payloadText(event.payload) + " dropped " + event.dropped);
    }
    for (const heardStep of step.onHear ?? []) {
      Promise.resolve(runStep(context, heardStep, true)).catch(() => undefined);
    }
  };
}

function subscribe(context, step) {
  const offered = events(context);
  try {
    subscriptions.push({ topic: step.subscribe, subscription: offered.subscribe(step.subscribe, hear(context, step.subscribe, step)) });
  } catch {
    return refused(context, "subscribe", step.subscribe);
  }
}

function publish(context, step) {
  const offered = events(context);
  for (let time = 0; time < (step.times ?? 1); time += 1) {
    try {
      offered.publish(step.topic, step.payload);
    } catch {
      return refused(context, "publish", step.topic);
    }
  }
}

function release(context, topic) {
  events(context);
  const held = subscriptions.findIndex((candidate) => candidate.topic === topic);
  if (held < 0) {
    return refused(context, "release", topic);
  }
  const [{ subscription }] = subscriptions.splice(held, 1);
  subscription.release();
}

async function provide(context, id) {
  try {
    context.provide(context.capability(id), methodsOf(implementations[id] ?? {}));
  } catch (error) {
    await info(context, "refused " + String(error?.code) + " " + String(error?.subject));
    return;
  }
  await info(context, "provided " + id);
}

async function logSetting(context, key) {
  const answer = await service(context, "weivel.config").get({ key });
  await info(context, key + "=" + settingText(answer));
}

/**
 * Runs one step, every call it makes reaching its provider before it returns: inside a listener, which runs it
 * without waiting, a wait or a pause holds the thread, as the listener's own call does.
 */
function runStep(context, step, inListener) {
  if ("log" in step) {
    return info(context, step.log);
  }
  if ("logSetting" in step) {
    return logSetting(context, step.logSetting);
  }
  if ("set" in step) {
    return service(context, "weivel.config").set({ key: step.set, value: settingOf(step.to) });
  }
  if ("absent" in step) {
    if (service(context, step.absent) !== undefined) {
      throw new Error(step.absent + " answered this plugin something");
    }
    return undefined;
  }
  if ("callScoped" in step) {
    return callScoped(context, step.callScoped);
  }
  if ("waitFor" in step) {
    return waitFor(step.waitFor, inListener);
  }
  if ("pause" in step) {
    return inListener ? sleepNow(step.pause) : sleep(step.pause);
  }
  if ("provide" in step) {
    return provide(context, step.provide);
  }
  if ("subscribe" in step) {
    return subscribe(context, step);
  }
  if ("publish" in step) {
    return publish(context, step.publish);
  }
  if ("release" in step) {
    return release(context, step.release);
  }
  throw new Error(step.throw);
}

function answerOf(action) {
  if ("echo" in action) {
    return (actionArguments) => actionArguments;
  }
  if ("answer" in action) {
    return () => action.answer;
  }
  if ("throw" in action) {
    return () => {
      throw new Error(action.throw);
    };
  }
  return () => undefined;
}

function actionOf(action) {
  const answer = answerOf(action);
  return async (actionArguments) => {
    for (const step of action.steps ?? []) {
      await runStep(activeContext, step, false);
    }
    return answer(actionArguments);
  };
}

function methodsOf(methods) {
  return Object.fromEntries(Object.entries(methods).map(([name, method]) => [name, actionOf(method)]));
}

export default {
  async activate(context) {
    activeContext = context;
    for (const [id, methods] of Object.entries(provides)) {
      context.services.register(context.service(id), methodsOf(methods));
    }
    for (const step of steps) {
      await runStep(context, step, false);
    }
  },
  actions: methodsOf(actions),
};
`;

/**
 * The source of an ES module realising `plugin`: its default export is the plugin. A `waitFor` step waits for its file
 * in `runDirectory`, for up to `boundMillis`.
 *
 * @throws Error for a step or an action of a kind this driver does not know.
 */
export function hostVectorEntrySource(plugin: HostVectorPlugin, runDirectory: string, boundMillis: number): string {
  refuseUnknown(plugin);
  return [
    `const runDirectory = ${JSON.stringify(runDirectory)};`,
    `const boundMillis = ${JSON.stringify(boundMillis)};`,
    `const steps = ${JSON.stringify(plugin.activate ?? [])};`,
    `const actions = ${JSON.stringify(plugin.actions ?? {})};`,
    `const provides = ${JSON.stringify(plugin.provides ?? {})};`,
    `const implementations = ${JSON.stringify(plugin.implements ?? {})};`,
    entryRuntime,
  ].join("\n");
}

/**
 * The manifest of a `host` vector's plugin `name`, consuming `consumes`, every id the program may offer it by default,
 * providing the services `provides` and the capabilities `implemented`.
 */
export function hostVectorManifest(
  name: string,
  entryFileName: string,
  consumes: readonly string[] = consumedServiceIds,
  provides: readonly string[] = [],
  implemented: readonly string[] = [],
  events?: HostVectorPlugin["events"],
): Readonly<Record<string, NativeValue>> {
  const services: Record<string, NativeValue> = { consumes: [...consumes] };
  if (provides.length > 0) {
    services.provides = [...provides];
  }
  const manifest: Record<string, NativeValue> = {
    api: 1,
    importName: name,
    language: "typescript",
    entry: entryFileName,
    services,
  };
  if (implemented.length > 0) {
    manifest.capabilities = { provides: [...implemented] };
  }
  if (events !== undefined) {
    manifest.events = events as NativeValue;
  }
  return manifest;
}
