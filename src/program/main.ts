import { messageOf } from "../host/activation-failure.js";
import { BoundedEnd } from "./ending.js";
import { failedRunExit, type RunHostOptions } from "./model.js";
import { runWatchedHost } from "./run.js";

/** The signals a platform asks a program to end by, each mapped onto the run's stop request. */
export function terminateSignals(platform: NodeJS.Platform = process.platform): readonly NodeJS.Signals[] {
  return platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
}

/** The longest period of setInterval and setTimeout, and so the longest bound. */
const longestPeriod = 2 ** 31 - 1;

/**
 * How many milliseconds the process of the command line may go on once its run was asked to end or began to, unless
 * `--end-within` says otherwise.
 *
 * @implNote Longer than the 10 seconds a host library may give its plugins itself, so that one that does ends first.
 */
export const endWithinMilliseconds = 15_000;

const usage = "usage: weivel-host [--end-within <milliseconds>] <host library> [arguments...]";

interface CommandLine {
  readonly endWithin: number;
  readonly hostLibraryPath: string;
  readonly programArguments: readonly string[];
}

/** The words of a command line read, or why they cannot be. */
function readCommandLine(words: readonly string[]): CommandLine | string {
  let endWithin = endWithinMilliseconds;
  let next = 0;
  while (words[next] === "--end-within") {
    const bound = words[next + 1];
    if (bound === undefined) {
      return usage;
    }
    endWithin = Number(bound);
    if (!/^[0-9]+$/.test(bound) || endWithin < 1 || endWithin > longestPeriod) {
      return `weivel-host: --end-within takes a whole number of milliseconds from 1 to ${longestPeriod}`;
    }
    next += 2;
  }
  const [hostLibraryPath, ...programArguments] = words.slice(next);
  if (hostLibraryPath?.startsWith("--end-within=")) {
    return "weivel-host: --end-within takes its milliseconds as an argument of its own";
  }
  return hostLibraryPath === undefined || hostLibraryPath.startsWith("--") ? usage : { endWithin, hostLibraryPath, programArguments };
}

/**
 * The host program's command line, `[--end-within <milliseconds>] <host library> <arguments...>`: runs the host library
 * with the arguments after it and answers the code to exit with, each terminate signal of the platform a stop request.
 *
 * The process ends within `--end-within` milliseconds of a stop request, or of the run's own end when none came,
 * `endWithinMilliseconds` by default: what still holds it up then is named on standard error and the process ended.
 * A terminate signal that comes once the run has ended does that at once. Both go on after this answered, so only a
 * program that then ends calls it, once: a second call in one process is refused where the addon bounds its end.
 *
 * @implNote A serve run waiting for a stop request with no tick due holds nothing Node counts as work, a signal
 * listener included, so Node would end the process there; an idle interval keeps it alive until the run ends.
 */
export async function main(commandLine: readonly string[] = process.argv.slice(2), options: Omit<RunHostOptions, "hostLibraryPath" | "arguments" | "signal"> = {}): Promise<number> {
  const read = readCommandLine(commandLine);
  if (typeof read === "string") {
    console.error(read);
    return failedRunExit;
  }
  const { hostLibraryPath, programArguments } = read;
  const stopRequest = new AbortController();
  let end: BoundedEnd;
  try {
    end = new BoundedEnd(read.endWithin, terminateSignals(), () => stopRequest.abort(), options.wireAddonPath);
  } catch (error) {
    console.error(`weivel-host: ${messageOf(error)}`);
    return failedRunExit;
  }
  const keepAlive = setInterval(() => {}, longestPeriod);
  try {
    return await runWatchedHost({ ...options, hostLibraryPath, arguments: programArguments, signal: stopRequest.signal }, end);
  } finally {
    clearInterval(keepAlive);
  }
}
