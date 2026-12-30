import { describe, expect, it } from "vitest";
import type { Logger } from "../../src/context/index.ts";
import { RunLog } from "../../src/program/run-log.ts";
import { uncaughtDuring } from "./joining-world.ts";

const levels = ["debug", "info", "warn", "error"] as const;

/** A caller's log whose every line fails, saying the line. */
const full: Logger = {
  debug: (message) => fails(message),
  info: (message) => fails(message),
  warn: (message) => fails(message),
  error: (message) => fails(message),
};

function fails(message: string): never {
  throw new Error(message);
}

/** A caller's log that keeps its lines on itself, as one written as a class does. */
class KeepingLog implements Logger {
  readonly lines: unknown[][] = [];
  debug(...line: unknown[]): void {
    this.lines.push(["debug", ...line]);
  }
  info(...line: unknown[]): void {
    this.lines.push(["info", ...line]);
  }
  warn(...line: unknown[]): void {
    this.lines.push(["warn", ...line]);
  }
  error(...line: unknown[]): void {
    this.lines.push(["error", ...line]);
  }
}

describe("a run's log", () => {
  it("hands each line to the caller's log as its own method, an error with its cause", () => {
    const kept = new KeepingLog();
    const log = new RunLog(kept);
    const cause = new Error("the cause");
    log.debug("a");
    log.info("b");
    log.warn("c");
    log.error("d", cause);
    expect(kept.lines).toEqual([["debug", "a"], ["info", "b"], ["warn", "c"], ["error", "d", cause]]);
    expect(kept.lines[3]![2]).toBe(cause);
  });

  it.each(levels)("writes through a detached %s", (level) => {
    const kept = new KeepingLog();
    const { [level]: write } = new RunLog(kept);
    write("a line");
    expect(kept.lines[0]!.slice(0, 2)).toEqual([level, "a line"]);
  });

  it.each(levels)("surfaces what the caller's %s throws, and throws nothing itself", async (level) => {
    const heard = await uncaughtDuring(async () => new RunLog(full)[level]("no room"));
    expect(heard).toEqual(["uncaughtException: no room"]);
  });

  it("surfaces every failure it held, in order, and holds none after", async () => {
    const log = new RunLog(full);
    log.holdsFailures();
    expect(await uncaughtDuring(async () => ["first", "second", "third"].forEach((line) => log.info(line)))).toEqual([]);
    expect(await uncaughtDuring(async () => log.surfacesHeld())).toEqual(["first", "second", "third"].map((line) => `uncaughtException: ${line}`));
    expect(await uncaughtDuring(async () => log.info("fourth"))).toEqual(["uncaughtException: fourth"]);
  });
});
