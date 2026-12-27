import { afterEach, describe, expect, it } from "vitest";
import type { DescribedHandle } from "../../src/host/index.ts";
import { bindLibrary, type BoundLibrary } from "../../src/host/libraries.ts";
import { moreCallsThanWorkers, playerId, Reels, reelsDeclaration, reelsLibraryPath, type Player } from "../library/reels.ts";
import { realStandard } from "../real-standard.ts";
import { alive, createHostWorld } from "./world.ts";

const opened: Reels[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map((reels) => reels.end()));
});

function shutReels(): Reels {
  const reels = new Reels();
  opened.push(reels);
  return reels;
}

interface Bound {
  readonly reels: Reels;
  readonly library: BoundLibrary;
  readonly player: Player;
  /** Each time the library's binary was unmapped. */
  readonly unmapped: string[];
}

function bound(): Bound {
  const standard = realStandard();
  const reels = shutReels();
  const unmapped: string[] = [];
  const library = bindLibrary(reelsLibraryPath, standard.readLibrary(reelsDeclaration).value!, () => unmapped.push("unmapped"), standard);
  return { reels, library, player: library.described.get(playerId) as unknown as Player, unmapped };
}

const untouched = { released: 0, releasedUnderCall: 0, metReleased: 0 };
const releasedOnce = { released: 1, releasedUnderCall: 0, metReleased: 0 };

describe("a handle a blocking call was handed", () => {
  it("outlives an unload that comes while the call runs, and is released once it returned", async () => {
    const { reels, library, player, unmapped } = bound();
    const reel = await player.load({ start: 4 });
    const frame = reels.playing(player.next({ playing: reel }));
    await reels.entered(1);

    library.unload();

    expect(reels.counts).toMatchObject(untouched);
    expect(unmapped).toEqual([]);
    reels.openGate();
    expect(await frame).toBe(5);
    expect(reels.counts).toMatchObject(releasedOnce);
    expect(unmapped).toEqual(["unmapped"]);
  });

  it("outlives an unload that comes while the call still waits for a worker", async () => {
    const { reels, library, player, unmapped } = bound();
    const occupying = await Promise.all(Array.from({ length: moreCallsThanWorkers }, () => player.load({ start: 0 })));
    const reel = await player.load({ start: 4 });
    const occupied = occupying.map((playing) => reels.playing(player.next({ playing })));
    const frame = reels.playing(player.next({ playing: reel }));
    await reels.entered(1);

    library.unload();

    expect(reels.counts).toMatchObject(untouched);
    expect(reels.counts.entered).toBeLessThanOrEqual(moreCallsThanWorkers);
    reels.openGate();
    expect(await frame).toBe(5);
    await Promise.all(occupied);
    expect(reels.counts).toMatchObject({ ...releasedOnce, released: moreCallsThanWorkers + 1 });
    expect(unmapped).toEqual(["unmapped"]);
  });

  it("outlives the unload inside a struct too", async () => {
    const { reels, library, player } = bound();
    const reel = await player.load({ start: 4 });
    const frame = reels.playing(player.splice({ clip: { reel, skip: 2 } }));
    await reels.entered(1);

    library.unload();

    expect(reels.counts).toMatchObject(untouched);
    reels.openGate();
    expect(await frame).toBe(7);
    expect(reels.counts).toMatchObject(releasedOnce);
  });

  it("outlives a close under a registration nobody released", async () => {
    const { reels, library, player, unmapped } = bound();
    library.awaitRelease(playerId);
    const frame = reels.playing(player.next({ playing: await player.load({ start: 4 }) }));
    await reels.entered(1);
    library.unload();

    library.close();

    expect(reels.counts).toMatchObject(untouched);
    reels.openGate();
    expect(await frame).toBe(5);
    expect(reels.counts).toMatchObject(releasedOnce);
    expect(unmapped).toEqual(["unmapped"]);
  });

  it("outlives its holder's own release, and no further call is handed it", async () => {
    const { reels, player } = bound();
    const reel = await player.load({ start: 4 });
    const frames = [reels.playing(player.next({ playing: reel })), reels.playing(player.next({ playing: reel }))];
    await reels.entered(2);

    reel.release();
    reel.release();

    expect(reels.counts).toMatchObject(untouched);
    await expect(player.next({ playing: reel })).rejects.toBeInstanceOf(TypeError);
    reels.openGate();
    await Promise.all(frames);
    expect(reels.counts).toMatchObject(releasedOnce);
  });

  it("holds the answer it was got through as well", async () => {
    const { reels, player } = bound();
    const loan = await player.lend();
    const reel: DescribedHandle = await loan.booth.load({ start: 4 });
    const frame = reels.playing(player.next({ playing: reel }));
    await reels.entered(1);

    loan.release();

    expect(reels.counts).toMatchObject({ ...untouched, loansReleased: 0 });
    reels.openGate();
    expect(await frame).toBe(5);
    expect(reels.counts).toMatchObject({ ...releasedOnce, loansReleased: 1, releasedAfterLoan: 0 });
  });

  it("is let go when the call is refused before it reaches the library", async () => {
    const { reels, library, player, unmapped } = bound();
    const reel = await player.load({ start: 4 });
    await expect(player.splice({ clip: { reel, skip: -1 } })).rejects.toBeInstanceOf(TypeError);

    library.unload();

    expect(reels.counts).toMatchObject({ ...releasedOnce, entered: 0 });
    expect(unmapped).toEqual(["unmapped"]);
  });

  it("outlives a host that is destroyed while the call runs", async () => {
    const standard = realStandard();
    const reels = shutReels();
    const { host } = createHostWorld({}, { contractsReader: standard });
    const library = alive(host.loadLibrary(standard.readLibrary(reelsDeclaration).value!, reelsLibraryPath));
    const player = library.described.get(playerId) as unknown as Player;
    const frame = reels.playing(player.next({ playing: await player.load({ start: 4 }) }));
    await reels.entered(1);

    await host.destroy();

    expect(reels.counts).toMatchObject(untouched);
    reels.openGate();
    expect(await frame).toBe(5);
    expect(reels.counts).toMatchObject(releasedOnce);
  });
});
