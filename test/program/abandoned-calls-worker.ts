/** Makes one blocking call through a host's pool of its own, says so, and is terminated before the call returned. */
import { parentPort, workerData } from "node:worker_threads";
import { standardBlockingCalls } from "../../src/program/wire/blocking.ts";
import { loadStandard } from "../../src/standard/index.ts";
import { deskOf, readingOf } from "../library/waits.ts";

const { standardPath, addonPath, characters, seed } = workerData as { standardPath: string; addonPath: string; characters: number; seed: number };
const standard = loadStandard(standardPath);
const { desk } = deskOf(standard, standardBlockingCalls(standard, addonPath));
void desk.read({ ...readingOf(seed), text: String.fromCharCode(97 + (seed % 26)).repeat(characters) });
parentPort!.postMessage("called");
