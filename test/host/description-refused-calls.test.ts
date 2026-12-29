import { afterEach, describe, expect, it, vi } from "vitest";
import koffi from "koffi";
import { CallArena } from "../../src/host/description/arena.ts";
import { HandleHoldings } from "../../src/host/description/handles.ts";
import { ReleaseCall } from "../../src/host/description/operations.ts";
import { bindLibrary, type BoundLibrary } from "../../src/host/libraries.ts";
import { playerId, Reels, reelsDeclaration, reelsLibraryPath, type Player } from "../library/reels.ts";
import { realStandard } from "../real-standard.ts";

/** More than koffi queues at once unless it is configured otherwise. */
const moreCallsThanKoffiQueues = (koffi.config().max_async_calls ?? 256) + 44;

const opened: Reels[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(opened.splice(0).map((reels) => reels.end()));
});

interface Bound {
  readonly reels: Reels;
  readonly library: BoundLibrary;
  readonly player: Player;
  readonly unmapped: string[];
}

function bound(): Bound {
  const standard = realStandard();
  const reels = new Reels();
  opened.push(reels);
  const unmapped: string[] = [];
  const library = bindLibrary(reelsLibraryPath, standard.readLibrary(reelsDeclaration).value!, () => unmapped.push("unmapped"), standard);
  return { reels, library, player: library.described.get(playerId) as unknown as Player, unmapped };
}

describe("a blocking call the worker's queue refuses", () => {
  it("gives back its handle, and its library is unmapped after the calls that ran", async () => {
    const { reels, library, player, unmapped } = bound();
    const loaded = await Promise.all(Array.from({ length: moreCallsThanKoffiQueues }, (_, start) => player.load({ start })));
    const freed = vi.spyOn(koffi, "free");
    const settling = Promise.allSettled(loaded.map((playing) => reels.playing(player.next({ playing }))));
    await reels.entered(1);

    library.unload();
    reels.openGate();
    const settled = await settling;

    const refused = settled.filter((frame) => frame.status === "rejected");
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.length).toBeLessThan(moreCallsThanKoffiQueues);
    expect(reels.counts).toMatchObject({ released: moreCallsThanKoffiQueues, releasedUnderCall: 0, metReleased: 0 });
    expect(unmapped).toEqual(["unmapped"]);
    expect(freed.mock.calls.length).toBeGreaterThanOrEqual(moreCallsThanKoffiQueues);
  });

  it("is refused without touching a handle that is still held", async () => {
    const { reels, player } = bound();
    const reel = await player.load({ start: 4 });
    const settling = Promise.allSettled(Array.from({ length: moreCallsThanKoffiQueues }, () => reels.playing(player.next({ playing: reel }))));
    await reels.entered(1);
    expect(reels.counts.released).toBe(0);
    reels.openGate();
    await settling;
    expect(await player.next({ playing: reel })).toBeGreaterThan(4);

    reel.release();

    expect(reels.counts).toMatchObject({ released: 1, releasedUnderCall: 0, metReleased: 0 });
  });
});

describe("what a call holds", () => {
  it("is let go of whole though one handle's release throws", () => {
    const arena = new CallArena();
    const letGo: string[] = [];
    arena.onFree(() => {
      throw new Error("the first is stuck");
    });
    arena.onFree(() => letGo.push("second"));

    expect(() => arena.free()).toThrow("the first is stuck");
    expect(letGo).toEqual(["second"]);
  });

  it("lets a library go once the last handle is freed, though the release of another threw", () => {
    const holdings = new HandleHoldings();
    const released: string[] = [];
    const arena = new CallArena();
    const stuck = holdings.hold(koffi.alloc("uint8_t", 1) as object, "reel", () => {
      throw new Error("the first is stuck");
    });
    const other = holdings.hold(koffi.alloc("uint8_t", 1) as object, "reel", () => released.push("other"));
    [stuck, other].forEach((handle) => holdings.pointerOf(handle, "reel", "a test", arena));
    holdings.releaseAll(() => released.push("all"));
    expect(released).toEqual([]);

    expect(() => arena.free()).toThrow("the first is stuck");
    expect(released).toEqual(["other", "all"]);
  });

  it("has an unload release every handle, though the release of one throws", () => {
    const holdings = new HandleHoldings();
    const released: string[] = [];
    holdings.hold(koffi.alloc("uint8_t", 1) as object, "reel", () => {
      throw new Error("the first is stuck");
    });
    holdings.hold(koffi.alloc("uint8_t", 1) as object, "reel", () => released.push("other"));

    expect(() => holdings.releaseAll(() => released.push("all"))).toThrow("the first is stuck");
    expect(released).toEqual(["other", "all"]);
  });
});

describe("a release of a definition", () => {
  it("counts as a call of its library while it runs, since it may call what the library was handed", () => {
    const order: string[] = [];
    const releasing = koffi.register(() => void order.push("releasing"), koffi.pointer(koffi.proto("void", ["void *", "void *"])));
    const release = new ReleaseCall(releasing as object, null, { begin: () => void order.push("begun"), end: () => void order.push("ended") });

    release.free(koffi.alloc("uint8_t", 1) as object);
    koffi.unregister(releasing);

    expect(order).toEqual(["begun", "releasing", "ended"]);
  });
});
