/**
 * Destroys a host while blocking calls of its library run and wait for a worker, each with a reel in its hands, and
 * prints what the library counted, a line of JSON each time, until the process ends: at its bound when the calls never
 * return, else by itself once they have.
 *
 * node|bun <this, bundled> <core> <standard> <addon> <bound in milliseconds> <never|soon> <pool|worker>
 */
import { EdgeSource } from "../../src/core/index.ts";
import { Host, isHostDestroyed } from "../../src/host/index.ts";
import { BoundedEnd } from "../../src/program/ending.ts";
import { standardBlockingCalls } from "../../src/program/wire/blocking.ts";
import { loadStandard } from "../../src/standard/index.ts";
import { moreCallsThanWorkers, playerId, Reels, reelsDeclaration, reelsLibraryPath, type Player } from "../library/reels.ts";

const [coreLibraryPath, standardPath, addonPath, bound, returning, route] = process.argv.slice(2) as [string, string, string, string, "never" | "soon", "pool" | "worker"];
const runExit = 7;

const standard = loadStandard(standardPath);
const reels = new Reels();
const print = (): void => console.log(JSON.stringify(reels.counts));
const end = new BoundedEnd(Number(bound), [], () => {}, addonPath);
const blockingCalls = route === "pool" ? standardBlockingCalls(standard, addonPath) : undefined;
const host = Host.create({ edgeSource: EdgeSource.Capabilities, coreLibraryPath, contractsReader: standard, ...(blockingCalls === undefined ? {} : { blockingCalls }) });
const library = host.loadLibrary(standard.readLibrary(reelsDeclaration).value!, reelsLibraryPath);
if (isHostDestroyed(library)) {
  throw new Error("The host was destroyed before it loaded a library.");
}
const player = library.described.get(playerId) as unknown as Player;
const calls = await Promise.all(Array.from({ length: moreCallsThanWorkers }, async () => ({ playing: await player.load({ start: 0 }) })));
const frames = calls.map((call) => player.next(call));
await reels.entered(blockingCalls === undefined ? 1 : calls.length);

end.leaves();
await host.destroy();
blockingCalls?.close();
process.exitCode = runExit;
end.stopped(runExit);
print();
if (returning === "never") {
  setInterval(print, 20);
} else {
  reels.openGate();
  await Promise.all(frames);
  print();
}
