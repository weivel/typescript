/** Makes one blocking call through a host's pool of its own, says so, and is terminated before the call returned. */
import { parentPort, workerData } from "node:worker_threads";
import { standardBlockingCalls } from "../../src/program/wire/blocking.ts";
import { loadStandard } from "../../src/standard/index.ts";
import { deskOf, readingOf } from "../library/waits.ts";

const { standardPath, addonPath, characters, copies, seed } = workerData as { standardPath: string; addonPath: string; characters: number; copies: number; seed: number };
const standard = loadStandard(standardPath);
const { desk } = deskOf(standard, standardBlockingCalls(standard, addonPath));
const text = String.fromCharCode(97 + (seed % 26)).repeat(characters);
const reading = readingOf(seed);
void desk.read({ ...reading, note: { ...reading.note, texts: Array.from({ length: copies }, () => text) } });
parentPort!.postMessage("called");
