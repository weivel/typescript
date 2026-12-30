import { consoleLogger, type Logger } from "../context/index.js";
import { EdgeSource } from "../core/index.js";
import { messageOf } from "../host/activation-failure.js";
import { DescribedCallError, Host, type LoadedLibrary } from "../host/index.js";
import { HostMode, loadStandard, type Standard } from "../standard/index.js";
import { letTheLoopTurn, RunEvents } from "./events.js";
import { loadDeclaredLibrary, loadHostLibrary } from "./libraries.js";
import { failedRunExit, isSet, type ActionEnding, type HostOutcome, type HostPlan, type RunHostOptions, type RunningHost } from "./model.js";
import { Crossing, crosses, wipeSecretsOf } from "./crossing.js";
import type { RunProgress } from "./ending.js";
import { Joins } from "./joins.js";
import { RunLog } from "./run-log.js";
import { standardBlockingCalls, type PooledCalls } from "./wire/blocking.js";
import { PluginRun } from "./plugins.js";
import { HostProvider } from "./provider.js";
import { StopRequest, type WaitEnd } from "./stop-request.js";
import { Wake } from "./wake.js";

/** Logs why a run ends early: a refusal the provider answered as what it is, anything else as an error. */
function logEnding(log: Logger, during: string, error: unknown): void {
  if (error instanceof DescribedCallError) {
    log.warn(`The run ends: ${error.message}`);
  } else {
    log.error(`The run ends: ${during} failed: ${messageOf(error)}`, error);
  }
}

/** Whether the plan sets only one of `action_service` and `action_method`, or sets either to an empty text. */
function namesItsMethodMalformedly(plan: HostPlan): boolean {
  const { action_service: service, action_method: method } = plan;
  return service === "" || method === "" || isSet(service) !== isSet(method);
}

/** The plan's action as a line about it names it: the method of a service, or the entry's action. */
function namedAction({ action_service: service, action_method: method, action_name: name }: HostPlan): string {
  return isSet(service) && isSet(method) ? `${service}.${method}` : `${name}`;
}

/** What a run waits on while it closes its calls between programs. */
const callsClose = "the calls between programs have not been closed";

/** Destroys the run's host, logging what goes wrong, so the run still answers its exit code. */
async function destroyQuietly(host: Host | undefined, log: Logger): Promise<void> {
  try {
    await host?.destroy();
  } catch (error) {
    log.error(`Destroying the host failed: ${messageOf(error)}`, error);
  }
}

/** What one run started with an OK `start` holds, and how it carries the plan out. */
class Run {
  readonly #host: Host;
  readonly #standard: Standard;
  readonly #provider: HostProvider;
  readonly #plan: HostPlan;
  readonly #stop: StopRequest;
  readonly #log: RunLog;
  readonly #plugins: PluginRun;
  readonly #libraries: LoadedLibrary[];
  readonly #starting: Starting;
  readonly #wireAddonPath: string | undefined;
  readonly #progress: RunProgress;
  /** What wakes the serving run: its events, and what changed between programs. */
  readonly #wake = new Wake();
  readonly #joins: Joins;
  /** The run's one event bus, made once the libraries are loaded, until every plugin's events are forgotten. */
  #events: RunEvents | undefined;
  /** The run's calls between programs, when its plan exports or imports or once a tick answered a join, to its end. */
  #crossing: Crossing | undefined;

  constructor(host: Host, standard: Standard, hostLibrary: LoadedLibrary, provider: HostProvider, plan: HostPlan, stop: StopRequest, options: RunHostOptions, log: RunLog, starting: Starting, progress: RunProgress) {
    this.#host = host;
    this.#standard = standard;
    this.#provider = provider;
    this.#plan = plan;
    this.#stop = stop;
    this.#log = log;
    this.#plugins = new PluginRun(host, standard, options.entryExport ?? "default", this.#log, progress);
    this.#libraries = [hostLibrary];
    this.#starting = starting;
    this.#wireAddonPath = options.wireAddonPath;
    this.#progress = progress;
    this.#joins = new Joins(provider, () => this.#crossing, () => this.#openedCrossing(), stop, this.#log);
  }

  #openedCrossing(): Crossing {
    this.#crossing ??= new Crossing({ host: this.#host, standard: this.#standard, plan: this.#plan, libraries: this.#libraries, log: this.#log, wake: this.#wake, addonPath: this.#wireAddonPath });
    return this.#crossing;
  }

  /** The object the plugin `importName` itself registered under `id` and still has registered, or undefined. */
  serviceOf(importName: string, id: string): unknown {
    return this.#plugins.serviceOf(importName, id);
  }

  /** Carries the plan out, releases every plugin, then calls `stop` last and answers its code. */
  async carryOut(): Promise<number> {
    const failure = await this.#failureOfThePlan();
    this.#log.holdsFailures();
    try {
      if (failure !== undefined) {
        logEnding(this.#log, "carrying out the plan", failure.error);
      }
      await this.#leaveThePlan();
      return await this.#stopTheRun();
    } finally {
      this.#log.surfacesHeld();
    }
  }

  async #leaveThePlan(): Promise<void> {
    this.#progress.leaves();
    await this.#whileWaitingOn(callsClose, async () => {
      await this.#crossing?.imports.stopConnecting();
      await this.#endExports();
    });
    try {
      await this.#plugins.releaseEvery();
    } catch (error) {
      this.#log.error(`Releasing the plugins failed: ${messageOf(error)}`, error);
    }
    await this.#closeCrossing();
    this.#events?.destroy();
    this.#events = undefined;
    this.#progress.waitsOn("its plugins left, but the run did not end");
  }

  async #failureOfThePlan(): Promise<{ readonly error: unknown } | undefined> {
    try {
      await this.#carryOutThePlan();
      return undefined;
    } catch (error) {
      return { error };
    }
  }

  /**
   * @implNote Activation is one phase, as `host.h` says: a stop requested while it runs takes effect once `started`
   * has been told every plugin's outcome, so it is read only after that call.
   */
  async #carryOutThePlan(): Promise<void> {
    this.#beginThePlan();
    if (this.#crossing !== undefined) {
      await this.#whileWaitingOn("the imports from other programs have not settled", () => this.#crossing?.awaitImports(() => this.#stop.requested));
    }
    const events = new RunEvents(this.#standard, this.#host, this.#plan.event_queue_capacity ?? 0, this.#log, this.#wake);
    this.#events = events;
    this.#plugins.askScopesOf(this.#libraries);
    const outcomes = await this.#activateEveryPlugin(events);
    this.#crossing?.provideExports(this.#plugins.activated());
    await this.#provider.started(outcomes);
    this.#starting.reach(this);
    if (this.#stop.requested) {
      return;
    }
    if (this.#plan.mode === HostMode.Serve) {
      await this.#serve(events);
    } else {
      await this.#provider.finished(await this.#runTheAction(events));
    }
  }

  /** Loads the plan's libraries, listens and begins to connect. Each secret of the plan is wiped however this ends. */
  #beginThePlan(): void {
    try {
      this.#refuseAMalformedPlan();
      this.#loadEveryLibrary();
      if (crosses(this.#plan)) {
        const crossing = this.#openedCrossing();
        crossing.contracts.handIn();
        crossing.openExports();
        crossing.connectImports();
      }
    } finally {
      wipeSecretsOf(this.#plan);
    }
  }

  #refuseAMalformedPlan(): void {
    const { mode } = this.#plan;
    if (mode !== HostMode.Serve && mode !== HostMode.Action) {
      throw new Error(`start answered the mode ${mode}, which this program does not run`);
    }
    if (mode === HostMode.Action && namesItsMethodMalformedly(this.#plan)) {
      throw new Error("start answered an action service without its method, a method without its service, or either empty");
    }
  }

  /** Names what the run waits on until `wait` settled. */
  async #whileWaitingOn(holding: string, wait: () => Promise<void> | undefined): Promise<void> {
    this.#progress.waitsOn(holding);
    try {
      await wait();
    } finally {
      this.#progress.waitsOn(undefined);
    }
  }

  async #endExports(): Promise<void> {
    try {
      await this.#crossing?.endExports();
    } catch (error) {
      this.#log.error(`Ending the exports failed: ${messageOf(error)}`, error);
    }
  }

  async #closeCrossing(): Promise<void> {
    try {
      await this.#whileWaitingOn("the calls other programs made into this one have not ended", () => this.#crossing?.awaitIdle());
      await this.#whileWaitingOn(callsClose, () => this.#crossing?.close());
    } catch (error) {
      this.#log.error(`Closing the calls between programs failed: ${messageOf(error)}`, error);
    }
    this.#crossing = undefined;
  }

  /** Loads the plan's libraries in order. @throws Error for the first that will not load, which ends the run. */
  #loadEveryLibrary(): void {
    for (const library of this.#plan.libraries) {
      this.#libraries.push(loadDeclaredLibrary(this.#host, this.#standard, library.binary, library.declaration));
    }
  }

  /** Every plugin's outcome, in the plan's order, each one attempted and followed by one delivery. */
  async #activateEveryPlugin(events: RunEvents): Promise<HostOutcome[]> {
    const outcomes: HostOutcome[] = [];
    for (const admitted of await this.#plugins.admitEvery(this.#plan.plugins)) {
      outcomes.push("handle" in admitted ? await this.#plugins.activate(admitted, events) : admitted);
      events.deliver();
    }
    return outcomes;
  }

  /**
   * Ticks at once, then at each time a tick answered and after each state told of a join, until a stop is requested,
   * delivering whenever something wakes the run meanwhile.
   *
   * @implNote The loop turns before each delivery a wake asks for, since listeners publishing to each other wake the
   * run again from every delivery, and without the turn no timer, stop request or I/O would ever be read.
   */
  async #serve(events: RunEvents): Promise<void> {
    let next = await this.#goOn(events, "due", undefined);
    while (!this.#stop.requested) {
      const ended = await this.#stop.until(next, this.#wake);
      if (ended === "stopped") {
        return;
      }
      if (ended === "woken") {
        await letTheLoopTurn();
      }
      next = await this.#goOn(events, ended, next);
    }
  }

  /** Delivers and tells what waits, then ticks unless the run was merely woken and nothing was told; when to tick next. */
  async #goOn(events: RunEvents, ended: WaitEnd, next: number | undefined): Promise<number | undefined> {
    events.deliver();
    const told = await this.#joins.tell();
    if (this.#stop.requested || (ended === "woken" && !told)) {
      return next;
    }
    const answered = await this.#provider.tick(Date.now());
    return (await this.#joins.take(answered.joins)) ? 0 : answered.at;
  }

  async #runTheAction(events: RunEvents): Promise<ActionEnding> {
    const { action_plugin: plugin, action_service: service, action_method: method } = this.#plan;
    const action =
      isSet(service) && isSet(method)
        ? this.#plugins.methodOf(plugin, service, method)
        : this.#plugins.actionOf(plugin, this.#plan.action_name);
    if (typeof action === "string") {
      return { failure: action };
    }
    this.#progress.waitsOn(`the action ${namedAction(this.#plan)} of ${plugin} has not ended`);
    try {
      return { result: await action(this.#plan.action_arguments) };
    } catch (error) {
      return { failure: messageOf(error) };
    } finally {
      this.#progress.waitsOn(undefined);
      events.deliver();
    }
  }

  async #stopTheRun(): Promise<number> {
    try {
      return await this.#provider.stop();
    } catch (error) {
      logEnding(this.#log, "stop", error);
      return failedRunExit;
    }
  }
}

/** Where a run tells the one who started it that `started` was told, and which run told it. */
class Starting {
  run: Run | undefined;
  readonly reached: Promise<void>;
  #reached: () => void = () => {};

  constructor() {
    this.reached = new Promise((resolve) => {
      this.#reached = resolve;
    });
  }

  reach(run: Run): void {
    this.run = run;
    this.#reached();
  }
}

/** One run of the program to its end, answering the code it exits with; it never rejects. */
async function runToTheEnd(options: RunHostOptions, stopSignal: AbortSignal, starting: Starting, progress: RunProgress): Promise<number> {
  const log = new RunLog(options.log ?? consoleLogger);
  const stop = new StopRequest(stopSignal);
  let host: Host | undefined;
  let blockingCalls: PooledCalls | undefined;
  let exit: number = failedRunExit;
  try {
    const standard = loadStandard(options.standardLibraryPath);
    blockingCalls = standardBlockingCalls(standard, options.wireAddonPath);
    host = Host.create({
      edgeSource: EdgeSource.Capabilities,
      ...(options.coreLibraryPath === undefined ? {} : { coreLibraryPath: options.coreLibraryPath }),
      contractsReader: standard,
      ...(blockingCalls === undefined ? {} : { blockingCalls }),
      log,
    });
    const hostLibrary = loadHostLibrary(host, standard, options.hostLibraryPath);
    const provider = HostProvider.of(hostLibrary, standard.serviceIds.host);
    let plan: HostPlan;
    try {
      plan = await provider.start(options.arguments ?? []);
    } catch (error) {
      logEnding(log, "start", error);
      return exit;
    }
    exit = await new Run(host, standard, hostLibrary, provider, plan, stop, options, log, starting, progress).carryOut();
    return exit;
  } catch (error) {
    log.error(`The host program could not run: ${messageOf(error)}`, error);
    return exit;
  } finally {
    progress.stopped(exit);
    stop.dispose();
    await destroyQuietly(host, log);
    blockingCalls?.close();
  }
}

/**
 * Starts the library at `hostLibraryPath` as a host program's provider, as `weivel/host.h` of the standard describes,
 * in this process, and answers the running host once `started` has been told every plugin's outcome, or once the run
 * has ended without getting that far. Every decision is the provider's; the program reads the clock and carries its
 * answers out, and once `start` answered OK it calls `stop` last whatever happened. `options.signal` and the answer's
 * `stop()` are the same stop request.
 *
 * The libraries are unloaded, and the core destroyed, once the run has ended.
 */
export function startHost(options: RunHostOptions): Promise<RunningHost> {
  return startWatchedHost(options, nobodyWatches);
}

const nobodyWatches: RunProgress = { leaves: () => {}, waitsOn: () => {}, stopped: () => {} };

async function startWatchedHost(options: RunHostOptions, progress: RunProgress): Promise<RunningHost> {
  const stopRequest = new AbortController();
  const requestStop = (): void => stopRequest.abort();
  const signal = options.signal;
  signal?.addEventListener("abort", requestStop, { once: true });
  if (signal?.aborted === true) {
    requestStop();
  }
  const starting = new Starting();
  const ended = runToTheEnd(options, stopRequest.signal, starting, progress).finally(() => signal?.removeEventListener("abort", requestStop));
  await Promise.race([starting.reached, ended]);
  return {
    ended,
    service: <Service>(plugin: string, id: string) => starting.run?.serviceOf(plugin, id) as Service | undefined,
    stop: () => {
      requestStop();
      return ended;
    },
  };
}

/**
 * Runs the program as `startHost` does and answers the code it exits with once the run has ended: `stop`'s, or
 * `failedRunExit` when `start` did not answer OK, in which case nothing else is called.
 */
export async function runHost(options: RunHostOptions): Promise<number> {
  return runWatchedHost(options, nobodyWatches);
}

/** `runHost`, telling `progress` how far the run is. */
export async function runWatchedHost(options: RunHostOptions, progress: RunProgress): Promise<number> {
  return (await startWatchedHost(options, progress)).ended;
}
