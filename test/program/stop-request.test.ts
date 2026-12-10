import { describe, expect, it } from "vitest";
import { StopRequest } from "../../src/program/stop-request.ts";

describe("a run's wait for its next tick", () => {
  it("reads the clock again after each wait and waits again while it still reads before the time", async () => {
    const readings = [0, 4, 9, 10];
    const read: number[] = [];
    const clock = (): number => {
      const now = readings[Math.min(read.length, readings.length - 1)]!;
      read.push(now);
      return now;
    };

    expect(await new StopRequest().until(10, undefined, clock)).toBe("due");

    expect(read).toEqual([0, 4, 9, 10]);
  });

  it("ends at once on a stop request, however far away the time is", async () => {
    const stopRequest = new AbortController();
    const started = Date.now();
    const waiting = new StopRequest(stopRequest.signal).until(Date.now() + 600_000);

    stopRequest.abort();

    expect(await waiting).toBe("stopped");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("ends when woken, before a time that has not come, and lets a time that has come go first", async () => {
    let woken = false;
    let wake: () => void = () => {};
    const waking = {
      take: () => {
        const taken = woken;
        woken = false;
        return taken;
      },
      arrived: () => new Promise<void>((resolve) => (wake = resolve)),
    };
    const stop = new StopRequest();
    const waiting = stop.until(Date.now() + 600_000, waking);

    woken = true;
    wake();
    expect(await waiting).toBe("woken");
    woken = true;
    expect(await stop.until(Date.now() - 1, waking)).toBe("due");
    expect(await stop.until(undefined, waking)).toBe("woken");
  });
});
