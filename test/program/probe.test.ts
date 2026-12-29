import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setImmediate as turn } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sharedLibraryFileName } from "../../src/core/index.ts";
import { failedRunExit } from "../../src/program/index.ts";
import { defaultWireAddonPath } from "../../src/program/wire/addon.ts";
import { bundleRelocatedProgram, killEveryChild, startChildProgram, type ChildProgram, type RelocatedProgram } from "./child.ts";
import { stubHostLibraryPath, temporaryDirectory } from "./world.ts";

const bound = 1500;
/** Longer than a run that ends by itself takes, on a machine under load too. */
const longerBound = 30_000;
/** What a machine under load may add to a run's start or end. */
const allowance = 45_000;
/** What bundling the program and copying its libraries may take on a machine under load. */
const bundlingTimeout = 180_000;
const runExit = 7;
/** Far more than any platform's pipe holds. */
const longText = 1 << 20;
/** Later than a thread that a plugin holds is waited for, well within the second in which what was written goes out. */
const late = 400;

/** A library of the plan that is loaded like any other, and whose unloading never returns. */
function lasting(): { binary: string; declaration: string } {
  const declaration = join(temporaryDirectory(), "library.json");
  const functions = [{ name: "nothing", symbol: "lasting_nothing", kind: "bytes" }];
  const services = [{ id: "lasting", revision: 1, functions }];
  writeFileSync(declaration, JSON.stringify({ importName: "lasting", version: "1.0.0", release: "lasting_release", services }));
  return { binary: join(import.meta.dirname, "..", "..", "native", "test", sharedLibraryFileName("lasting")), declaration };
}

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
}, bundlingTimeout);

afterEach(killEveryChild);
afterAll(() => relocated.remove());

const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

interface RunOptions {
  /** The bundled program, the one with its addon unless another is named. */
  readonly program?: string;
  /** What the plan holds beside its one plugin, and instead of what a serving one does. */
  readonly stubHost?: Record<string, unknown>;
  readonly output?: "ignore" | "pipe";
  readonly bound?: number;
  /** What Node is told before the program it runs. */
  readonly nodeOptions?: readonly string[];
}

/** A run of the bundled command line, whose one plugin's entry module is `entry`. */
class Leaving {
  readonly #directory = temporaryDirectory();
  readonly #program: ChildProgram;
  readonly #bound: number;
  readonly #ended: Promise<Omit<Ended, "after"> & { at: number }>;
  #since = Date.now();
  #said = "";

  constructor(entry: string, options: RunOptions = {}) {
    this.#bound = options.bound ?? bound;
    mkdirSync(join(this.#directory, "alpha"));
    writeFileSync(join(this.#directory, "alpha", "manifest.json"), JSON.stringify(manifest));
    writeFileSync(join(this.#directory, "alpha", "entry.mjs"), entry);
    const plugins = [{ name: "alpha", directory: "alpha", manifest: "alpha/manifest.json", entry: "alpha/entry.mjs" }];
    writeFileSync(join(this.#directory, "stub-host.json"), JSON.stringify({ mode: "serve", exit: runExit, plugins, ...options.stubHost }));
    const commandLine = [...(options.nodeOptions ?? []), options.program ?? relocated.program, "--end-within", String(this.#bound), stubHostLibraryPath, this.#directory];
    this.#program = startChildProgram(commandLine, options.output);
    this.child.stderr?.on("data", (chunk: Buffer) => (this.#said += chunk.toString()));
    const allSaid = new Promise((resolve) => this.child.stderr?.on("end", resolve));
    this.#ended = new Promise((resolve) =>
      this.child.on("exit", (code, signal) => {
        const at = Date.now();
        void allSaid.then(() => resolve({ code, signal, said: this.#said, at }));
      }),
    );
  }

  get child(): ChildProgram["child"] {
    return this.#program.child;
  }

  get record(): readonly string[] {
    return this.#linesOf("record.txt");
  }

  #linesOf(name: string): readonly string[] {
    try {
      return readFileSync(join(this.#directory, name), "utf8").split(/\r?\n/);
    } catch {
      return [];
    }
  }

  /** Waits until the run wrote `line` into its file `name`. */
  async written(name: string, line: string): Promise<this> {
    const since = Date.now();
    while (!this.#linesOf(name).includes(line)) {
      expect(Date.now() - since, `the run never wrote ${line}: ${this.#said}`).toBeLessThan(allowance);
      await pause(5);
    }
    return this;
  }

  requestStop(): void {
    this.#since = Date.now();
    this.#program.requestStop();
  }

  /** Asks once more; what came after is still counted from the first request. */
  askAgain(): void {
    this.#program.requestStop();
  }

  /** Asks again and again, as often as this process can, until the program is gone. */
  async askUntilTheEnd(): Promise<Ended> {
    let isGone = false;
    const ended = this.end().finally(() => (isGone = true));
    while (!isGone) {
      this.askAgain();
      await pause(1);
    }
    return ended;
  }

  /** Asks the run to end once it ticked. */
  async ask(): Promise<this> {
    return this.askOnceWritten("record.txt", "tick 1 first");
  }

  /** Asks the run to end once it wrote `line` into its file `name`. */
  async askOnceWritten(name: string, line: string): Promise<this> {
    await this.written(name, line);
    this.requestStop();
    return this;
  }

  async end(): Promise<Ended> {
    const ended = await Promise.race([this.#ended, pause(this.#bound + allowance)]);
    if (ended === undefined) {
      throw new Error(`the process went on past its bound: ${this.#said}`);
    }
    return { ...ended, after: ended.at - this.#since, said: this.#said };
  }
}

const opening = `weivel-host: the run did not end within ${bound} milliseconds, so its process is ended: `;
const leftOpen = "the run ended, but something a plugin or a library left holds the process";
/** What is said once a run ended that left `kinds` open, which Node names and Bun does not. */
function expectLeftOpen(said: string, ...kinds: string[]): void {
  const named = "Bun" in globalThis ? [] : ["(open: ", ...kinds];
  for (const words of [`${opening}${leftOpen}`, ...named]) {
    expect(said).toContain(words);
  }
}

/** An entry's `says`, which writes `says("what")` as a line into the file `said.txt` beside its plugin's directory. */
const says = `
  import { appendFileSync } from "node:fs";
  const says = (what) => appendFileSync(new URL("../said.txt", import.meta.url), what + "\\n");
`;
/**
 * What an entry runs to make the program's own exit hang, as a library does whose unloading never ends: the platform
 * itself calls a function that never returns, out of what it runs as a process exits.
 *
 * @implNote glibc answers no lookup by the name `atexit`, only by the one that stands behind it.
 */
const hangsAtExit = `
  import koffi from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "..", "node_modules", "koffi", "index.js")).href)};
  if (process.platform === "win32") {
    const kernel = koffi.load("kernel32.dll");
    const slot = kernel.func("uint32_t FlsAlloc(void* callback)")(kernel.symbol("Sleep", "void"));
    kernel.func("int FlsSetValue(uint32_t slot, uintptr_t value)")(slot, 0xffffffff);
  } else {
    const runtime = koffi.load(null);
    runtime.func("int __cxa_atexit(void* handler, void* given, void* library)")(runtime.symbol("pause", "void"), null, null);
  }
`;
const neverSettles = "export default { activate() {}, deactivate: () => new Promise(() => {}) };";

describe("the end of the command line's process", { timeout: longerBound + 2 * allowance }, () => {
  it("comes with stop's code as soon as every plugin left", async () => {
    const run = await new Leaving("export default { activate() {} };", { bound: longerBound }).ask();

    const { code, said } = await run.end();

    expect(code).toBe(runExit);
    expect(said).not.toContain("did not end within");
  });

  it("comes with stop's code for a plugin that needs longer, within a longer bound", async () => {
    const slowly = "export default { activate() {}, deactivate: () => new Promise((resolve) => setTimeout(resolve, 2000)) };";
    const run = await new Leaving(slowly, { bound: longerBound }).ask();

    const { code, said } = await run.end();

    expect(code, said).toBe(runExit);
    expect(run.record).toContain("stop");
  });

  it("comes at the bound for an activation that never ends, and names its plugin", async () => {
    const entry = `${says} export default { activate: () => { says("activates"); return new Promise(() => {}); } };`;
    const run = await new Leaving(entry).askOnceWritten("said.txt", "activates");

    const { code, after, said } = await run.end();

    expect(code, said).toBe(failedRunExit);
    expect(after).toBeGreaterThanOrEqual(bound);
    expect(said).toContain(opening);
    expect(said).toContain("manifest.json has not activated");
    expect(run.record).not.toContain("stop");
  });

  it("comes at the bound for an action that never ends, and names it", async () => {
    const entry = `${says} export default { activate() {}, actions: { wave: () => { says("waves"); return new Promise(() => {}); } } };`;
    const stubHost = { mode: "action", action: { plugin: "alpha", name: "wave", arguments: null } };
    const run = await new Leaving(entry, { stubHost }).askOnceWritten("said.txt", "waves");

    const { code, after, said } = await run.end();

    expect(code, said).toBe(failedRunExit);
    expect(after).toBeGreaterThanOrEqual(bound);
    expect(said).toMatch(/the action wave of .*manifest\.json has not ended/);
    expect(run.record).not.toContain("stop");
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
    const { code, said } = await new Leaving(neverSettles, { stubHost: { refuse: { tick: 1 } } }).end();

    expect(code, said).toBe(failedRunExit);
    expect(said).toContain("manifest.json has not left");
  });

  it("comes at the bound for a plugin that holds the program's own thread", async () => {
    const run = await new Leaving("export default { activate() {}, deactivate() { for (;;); } };").ask();

    const { code, after, said } = await run.end();

    expect(code, said).toBe(failedRunExit);
    expect(after).toBeGreaterThanOrEqual(bound);
    expect(said).toContain(opening);
    expect(said).toContain("manifest.json has not left\n");
  });

  it("comes at the bound for a terminate signal sent while a plugin already holds the program's own thread", async () => {
    const entry = `${says} export default { activate() { setTimeout(() => { says("holds"); for (;;); }, 200); } };`;
    const run = await new Leaving(entry).askOnceWritten("said.txt", "holds");

    const { code, after, said } = await run.end();

    expect(code, said).toBe(failedRunExit);
    expect(after).toBeGreaterThanOrEqual(bound);
    expect(said).toContain(`${opening}the run is still at its plan\n`);
  });

  it("comes at the bound for an activation that holds the program's own thread", async () => {
    const entry = `${says} export default { activate() { says("activates"); for (;;); } };`;
    const run = await new Leaving(entry).askOnceWritten("said.txt", "activates");

    const { code, after, said } = await run.end();

    expect(code, said).toBe(failedRunExit);
    expect(after).toBeGreaterThanOrEqual(bound);
    expect(said).toContain("manifest.json has not activated\n");
  });

  it("comes with stop's code for a run that stops while the last words are said, and says them once", async () => {
    const run = new Leaving(`${says}
      import { Worker } from "node:worker_threads";
      const fillsStandardError = \`
        const { writeSync } = require("node:fs");
        const text = Buffer.alloc(${longText}, "x");
        const never = new Int32Array(new SharedArrayBuffer(4));
        for (let from = 0; from < text.length; ) {
          try {
            from += writeSync(2, text, from);
          } catch (error) {
            if (error.code !== "EAGAIN") throw error;
            Atomics.wait(never, 0, 0, 1);
          }
        }
      \`;
      export default {
        activate() { setInterval(() => { if (process.exitCode !== undefined) says("knows its code"); }, 10); },
        deactivate() {
          new Worker(fillsStandardError, { eval: true });
          const until = Date.now() + 1900;
          while (Date.now() < until);
        },
      };
    `);
    run.child.stderr?.pause();
    await run.ask();
    await run.written("said.txt", "knows its code");
    run.child.stderr?.resume();

    const { code, said } = await run.end();

    expect(code).toBe(runExit);
    expect(said.split("weivel-host: the run did not end").length).toBe(2);
  });

  it("comes as soon as the last words are said while a plugin holds the program's own thread", { retry: 3 }, async () => {
    const run = await new Leaving("export default { activate() {}, deactivate() { for (;;); } };").ask();

    const { after, said } = await run.end();

    expect(said).toContain(opening);
    expect(after).toBeLessThan(bound + 1000);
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
    expectLeftOpen(said, "Timeout", "TCP");
  });

  it("comes at the bound for a run that never started, in the words of one that ended", async () => {
    const holdsNode = ["--import", "data:text/javascript,setInterval(() => {}, 1000)"];
    const run = new Leaving(neverSettles, { stubHost: { refuse: { start: "nothing to run" } }, nodeOptions: holdsNode });

    const { code, said } = await run.end();

    expect(code, said).toBe(failedRunExit);
    expect(said).toContain(`${opening}${leftOpen}`);
  });

  it("changes nothing for a second request while the plugins leave", async () => {
    const run = await new Leaving(neverSettles).ask();
    await pause(300);
    run.askAgain();

    const { code, after, said } = await run.end();

    expect(code, said).toBe(failedRunExit);
    expect(after).toBeGreaterThanOrEqual(bound);
    expect(said).toContain("manifest.json has not left");
  });

  it("comes at once with stop's code for a second request once the run ended", async () => {
    const run = await new Leaving("export default { activate() { setInterval(() => {}, 1000); } };", { bound: longerBound }).ask();
    await run.written("record.txt", "stop");
    await pause(500);
    run.askAgain();

    const { code, after, said } = await run.end();

    expect(code, said).toBe(runExit);
    expect(after).toBeLessThan(longerBound);
    expect(said).toContain("weivel-host: asked to end after its run, so its process is ended: the run ended, but something");
  });

  it("comes with stop's code however soon a second request follows the first", { timeout: 10 * allowance }, async () => {
    const codes: (number | null | string)[] = [];
    for (let gap = 0; gap <= 90; gap += 3) {
      const run = await new Leaving("export default { activate() {} };", { bound: longerBound }).ask();
      await pause(gap);
      run.askAgain();
      const { code, signal } = await run.end();
      codes.push(code ?? signal);
    }

    expect(codes).toEqual(codes.map(() => runExit));
  });

  it("STRESS", { timeout: 10 * allowance }, async () => {
    const until = Date.now() + Number(process.env.FOR ?? 45) * 1000; let rounds = 0, bad = 0;
    const one = async (kind: number) => {
      while (Date.now() < until) {
        const run = await new Leaving("export default { activate() {} };", { bound: 9000 }).ask();
        if (kind === 1) { await pause(rounds % 40); run.askAgain(); }
        const pid = run.child.pid!;
        const looks = setTimeout(() => {
          const looked = spawnSync("bash", ["-c", `cd /proc/${pid}/task; for t in *; do echo "T $t $(cat $t/comm) $(cut -d' ' -f3,14,15 $t/stat) $(cat $t/wchan) $(grep -E 'SigBlk|SigPnd|ShdPnd' $t/status | tr '\\n\\t' '  ') $(sudo cat $t/syscall)"; done; sudo gdb -p ${pid} -batch -ex 'thread 1' -ex 'bt 60' -ex 'info registers rip' 2>&1 | grep -E '^#|^Thread|^rip' | cut -c1-260`], { encoding: "utf8" });
          appendFileSync("/tmp/stress.txt", "LOOK " + looked.stdout + looked.stderr + "\n");
        }, 3500);
        const { code, signal, after, said } = await (kind === 2 ? run.askUntilTheEnd() : run.end());
        clearTimeout(looks); rounds++;
        if (code !== runExit || after > 3400) { bad++; appendFileSync("/tmp/stress.txt", JSON.stringify({ kind, code, signal, after, record: run.record, said }) + "\n"); }
      }
    };
    await Promise.all((process.env.KINDS ?? "2").split(",").map(Number).map(one));
    appendFileSync("/tmp/stress.txt", `rounds ${rounds} bad ${bad}\n`);
  });

  it("comes at the bound with stop's code for a timer left open, without running what a library would hang in as the process exits", async () => {
    const run = await new Leaving(`${hangsAtExit} export default { activate() { setInterval(() => {}, 1000); } };`).ask();

    const { code, after, said } = await run.end();

    expect(code, said).toBe(runExit);
    expect(after).toBeGreaterThanOrEqual(bound);
    expect(said).toContain(`${opening}${leftOpen}`);
  });

  it("comes at once for a second request while a library's unloading never ends", async () => {
    const run = await new Leaving(`${hangsAtExit} export default { activate() { setInterval(() => {}, 1000); } };`, { bound: longerBound }).ask();
    await run.written("record.txt", "stop");
    await pause(500);
    run.askAgain();

    const { code, after, said } = await run.end();

    expect(code, said).toBe(runExit);
    expect(after).toBeLessThan(longerBound);
  });

  it("comes at the bound with stop's code for a library of the plan whose unloading never returns", async () => {
    const run = await new Leaving("export default { activate() {} };", { stubHost: { libraries: [lasting()] } }).ask();

    const { code, after, said } = await run.end();

    expect(run.record).toContain("stop");
    expect(said).toContain("lasting: its unloading never returns");
    expect(code, said).toBe(runExit);
    expect(after).toBeGreaterThanOrEqual(bound);
    expect(said).toContain(`${opening}${leftOpen}`);
  });

  it("is counted once for a process, and refused to whoever asks again", () => {
    const asks = `
      const addon = require(${JSON.stringify(defaultWireAddonPath())});
      console.log(addon.boundTheEnd(60000, 1, () => {}));
      addon.boundTheEnd(60000, 1, () => {});
    `;

    const asked = spawnSync(process.execPath, ["-e", asks], { encoding: "utf8" });

    expect(asked.stdout.trim()).toBe("true");
    expect(asked.stderr).toContain("the end of this process is bounded already");
  });

  /** In several writes, since what the program says itself may come between two of them. */
  const writesMuch = (stream: "stdout" | "stderr"): string => `
    export default {
      activate() { setInterval(() => {}, 1000); },
      deactivate() { for (let part = 0; part < 4; part++) process.${stream}.write("#".repeat(${longText / 4})); },
    };
  `;

  it.each(["stdout", "stderr"] as const)("loses nothing of what a plugin wrote to a pipe on %s that is read only after the bound came", async (stream) => {
    const run = new Leaving(writesMuch(stream), { output: "pipe" });
    const closed = new Promise((resolve) => run.child.on("close", resolve));
    let read = 0;
    run.child[stream]?.on("data", (chunk: Buffer) => (read += chunk.toString().split("#").length - 1));
    run.child[stream]?.pause();
    await run.ask();
    await pause(bound + late);
    run.child[stream]?.resume();

    const { said } = await run.end();
    await closed;

    expect(said).toContain(opening);
    expect(read).toBe(longText);
  });

  it("comes all the same when nobody reads what a plugin wrote", async () => {
    const run = await new Leaving(writesMuch("stdout"), { output: "pipe" }).ask();

    const ended = await run.end();

    expect(ended.after).toBeGreaterThanOrEqual(bound);
    expect(ended.said).toContain(opening);
  });
});

describe("the end of the command line's process without the addon", { timeout: longerBound + 2 * allowance }, () => {
  let bare: RelocatedProgram;

  beforeAll(async () => {
    bare = await bundleRelocatedProgram();
    rmSync(join(bare.directory, "weivel_addon.node"));
  }, bundlingTimeout);
  afterAll(() => bare.remove());

  const holdsATimer = "setInterval(() => {}, 1000);";

  it("says once that a plugin holding the program's thread is not ended, and comes at the bound for what is left open", async () => {
    const run = await new Leaving(`export default { activate() { ${holdsATimer} } };`, { program: bare.program }).ask();

    const { code, after, said } = await run.end();

    expect(code, said).toBe(runExit);
    expect(after).toBeGreaterThanOrEqual(bound);
    expect(said.split("the end is not bounded for a plugin that holds the program's thread").length, said).toBe(2);
    expectLeftOpen(said, "Timeout");
  });

  it.skipIf(process.platform === "win32")("comes a second after the bound when nobody reads what a plugin wrote", async () => {
    const entry = `export default { activate() { ${holdsATimer} }, deactivate() { process.stdout.write("x".repeat(${longText})); } };`;
    const run = await new Leaving(entry, { program: bare.program, output: "pipe" }).ask();

    const { code, after, said } = await run.end();

    expect(code, said).toBe(runExit);
    expect(after).toBeGreaterThanOrEqual(bound);
  });

  it("comes at once with stop's code for a second request once the run ended", async () => {
    const run = await new Leaving(`export default { activate() { ${holdsATimer} } };`, { program: bare.program, bound: longerBound }).ask();
    await run.written("record.txt", "stop");
    await pause(500);
    run.askAgain();

    const { code, after, said } = await run.end();

    expect(code, said).toBe(runExit);
    expect(after).toBeLessThan(longerBound);
  });
});

describe("a program whose addon does not load", () => {
  it("runs nothing and says so in one line that names the file", async () => {
    const broken = await bundleRelocatedProgram();
    const directory = temporaryDirectory();
    const addon = join(broken.directory, "weivel_addon.node");
    try {
      writeFileSync(addon, "no library of any platform");
      writeFileSync(join(directory, "stub-host.json"), JSON.stringify({ mode: "serve", plugins: [], refuse: { tick: 1 } }));

      const ran = spawnSync(process.execPath, [broken.program, stubHostLibraryPath, directory], { encoding: "utf8" });

      expect(ran.status).toBe(failedRunExit);
      expect(ran.stderr.trim().split("\n"), ran.stderr).toHaveLength(1);
      expect(ran.stderr).toContain(`weivel-host: ${realpathSync(addon)} is there but does not load, so nothing is run: `);
      expect(existsSync(join(directory, "record.txt"))).toBe(false);
    } finally {
      broken.remove();
    }
  }, bundlingTimeout);
});
