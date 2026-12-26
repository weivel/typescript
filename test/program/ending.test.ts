import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { failedRunExit } from "../../src/program/index.ts";
import { bundleRelocatedProgram, killEveryChild, startChildProgram, type ChildProgram, type RelocatedProgram } from "./child.ts";
import { hostTestTimeout, stubHostLibraryPath, temporaryDirectory } from "./world.ts";

const bound = 1500;
/** What a machine under load may add to a run's start or end. */
const allowance = 15_000;
const runExit = 7;
/** Far more than any platform's pipe holds. */
const longText = 1 << 20;

const manifest = { contracts: { "weivel.typescript": 1 }, importName: "alpha", language: "typescript", entry: "entry.mjs", services: {} };

interface Ended {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly after: number;
  readonly said: string;
}

let relocated: RelocatedProgram;

beforeAll(async () => {
  relocated = await bundleRelocatedProgram();
});

afterEach(killEveryChild);
afterAll(() => relocated.remove());

const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** A run of the bundled command line, whose one plugin's entry module is `entry`. */
class Leaving {
  readonly #directory = temporaryDirectory();
  readonly #program: ChildProgram;
  readonly #ended: Promise<Omit<Ended, "after"> & { at: number }>;
  #since = Date.now();
  #said = "";

  constructor(entry: string, stubHost: Record<string, unknown> = {}, output: "ignore" | "pipe" = "ignore") {
    mkdirSync(join(this.#directory, "alpha"));
    writeFileSync(join(this.#directory, "alpha", "manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(this.#directory, "alpha", "entry.mjs"), entry);
    const plugins = [{ name: "alpha", directory: "alpha", manifest: "alpha/manifest.json", entry: "alpha/entry.mjs" }];
    writeFileSync(join(this.#directory, "stub-host.json"), JSON.stringify({ mode: "serve", exit: runExit, plugins, ...stubHost }));
    this.#program = startChildProgram([relocated.program, "--end-within", String(bound), stubHostLibraryPath, this.#directory], output);
    this.child.stderr?.on("data", (chunk: Buffer) => (this.#said += chunk.toString()));
    this.#ended = new Promise((resolve) => this.child.on("exit", (code, signal) => resolve({ code, signal, said: this.#said, at: Date.now() })));
  }

  get child(): ChildProgram["child"] {
    return this.#program.child;
  }

  get record(): readonly string[] {
    try {
      return readFileSync(join(this.#directory, "record.txt"), "utf8").split(/\r?\n/);
    } catch {
      return [];
    }
  }

  /** Asks the run to end once it ticked. */
  async ask(): Promise<this> {
    while (!this.record.includes("tick 1 first")) {
      expect(Date.now() - this.#since, `the run never ticked: ${this.#said}`).toBeLessThan(allowance);
      await pause(5);
    }
    this.#since = Date.now();
    this.#program.requestStop();
    return this;
  }

  async end(): Promise<Ended> {
    const ended = await Promise.race([this.#ended, pause(bound + allowance)]);
    if (ended === undefined) {
      throw new Error(`the process went on past its bound: ${this.#said}`);
    }
    return { ...ended, after: ended.at - this.#since, said: this.#said };
  }
}

/** The process was killed by its own worker, which answers 1 on Windows and the signal elsewhere. */
function expectKilled(ended: Ended): void {
  expect(process.platform === "win32" ? ended.code : ended.signal).toBe(process.platform === "win32" ? 1 : "SIGKILL");
}

const opening = `weivel-host: the run did not end within ${bound} milliseconds, so its process is ended: `;
const neverSettles = "export default { activate() {}, deactivate: () => new Promise(() => {}) };";

describe("the end of the command line's process", { timeout: hostTestTimeout }, () => {
  it("comes with stop's code as soon as every plugin left", async () => {
    const run = await new Leaving("export default { activate() {} };").ask();

    const { code, said } = await run.end();

    expect(code).toBe(runExit);
    expect(said).not.toContain("did not end within");
  });

  it("comes at the bound for a plugin that never leaves after a terminate signal", async () => {
    const run = await new Leaving(neverSettles).ask();

    const { code, after, said } = await run.end();

    expect(code, said).toBe(failedRunExit);
    expect(after).toBeGreaterThanOrEqual(bound);
    expect(said).toContain(opening);
    expect(said).toContain("manifest.json has not left");
    expect(run.record).not.toContain("stop");
  });

  it("comes at the bound for a plugin that never leaves a run its host library ended", async () => {
    const { code, said } = await new Leaving(neverSettles, { refuse: { tick: 1 } }).end();

    expect(code, said).toBe(failedRunExit);
    expect(said).toContain("manifest.json has not left");
  });

  it("comes at the bound for a plugin that holds the program's own thread", async () => {
    const run = await new Leaving("export default { activate() {}, deactivate() { for (;;); } };").ask();

    const ended = await run.end();

    expectKilled(ended);
    expect(ended.after).toBeGreaterThanOrEqual(bound);
    expect(ended.said).toContain(opening);
    expect(ended.said).toContain("manifest.json has not left\n");
  });

  it("comes at the bound with stop's code for a timer and a socket left open after stop answered", async () => {
    const run = await new Leaving(`
      import { createServer } from "node:net";
      export default {
        activate: () => new Promise((resolve) => {
          setInterval(() => {}, 1000);
          createServer().listen(0, "127.0.0.1", resolve);
        }),
      };
    `).ask();

    const { code, after, said } = await run.end();

    expect(run.record).toContain("stop");
    expect(code, said).toBe(runExit);
    expect(after).toBeGreaterThanOrEqual(bound);
    expect(said).toContain(`${opening}the run ended, but something a plugin or a library left holds the process (open: `);
    expect(said).toMatch(/Timeout/);
    expect(said).toMatch(/TCP/);
  });

  const writesMuch = `export default { activate() { setInterval(() => {}, 1000); }, deactivate() { process.stdout.write("x".repeat(${longText})); } };`;

  it("loses nothing of what a plugin wrote to a pipe that is read only once the bound came", async () => {
    const run = await new Leaving(writesMuch, {}, "pipe").ask();
    await pause(bound + 200);
    let read = 0;
    run.child.stdout?.on("data", (chunk: Buffer) => (read += chunk.length));
    const closed = new Promise((resolve) => run.child.on("close", resolve));

    const { code, said } = await run.end();
    await closed;

    expect(code, said).toBe(runExit);
    expect(read).toBe(longText);
  });

  it("comes all the same when nobody reads what a plugin wrote", async () => {
    const run = await new Leaving(writesMuch, {}, "pipe").ask();

    const ended = await run.end();

    expect(ended.after).toBeGreaterThanOrEqual(bound);
    expect(ended.said).toContain(opening);
  });
});
