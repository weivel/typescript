// copies.mjs <runs> [test file]: what a worker's connects leave under Bun, both trees in turn, the test's bound as it is
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const [runs, ...files] = process.argv.slice(2);
const trees = { before: "../before", mended: "../mended" };
const waited = "await vi.waitFor(() => expect(megabytesSince(before)).toBeLessThan(megabytes * connects), { timeout: 10_000, interval: 100 });";
const told = `let least = Infinity; const first = megabytesSince(before); try { await vi.waitFor(() => { least = Math.min(least, megabytesSince(before)); expect(megabytesSince(before)).toBeLessThan(megabytes * connects); }, { timeout: 10_000, interval: 100 }); } finally { console.log("LEFT " + first.toFixed(0) + " " + least.toFixed(0)); }`;
const left = { before: [], mended: [] };
const failed = { before: {}, mended: {} };
for (const tree of Object.values(trees)) {
  const path = `${tree}/test/program/wire.test.ts`;
  const source = readFileSync(path, "utf8");
  if (!source.includes(told)) {
    if (!source.includes(waited)) throw new Error("the test changed");
    writeFileSync(path, source.replace(waited, () => told));
  }
}
for (let run = 0; run < Number(runs); run++) {
  for (const [name, cwd] of Object.entries(trees)) {
    const { stdout, stderr } = spawnSync("npx", ["--yes", "bun@1.4.4", "--bun", "vitest", "run", ...files], { cwd, encoding: "utf8", timeout: 240_000, env: { ...process.env, NO_COLOR: "1" } });
    const output = stdout + stderr;
    left[name].push(/LEFT (-?\d+ -?\d+)/.exec(output)?.[1] ?? "none");
    for (const [, test] of output.matchAll(/^ FAIL +(.*)$/gm)) failed[name][test] = (failed[name][test] ?? 0) + 1;
  }
}
for (const name of Object.keys(trees)) console.log(`RESULT ${files[0] ?? "whole suite"} ${name} runs=${runs} left(first least)=${left[name].join(", ")} failed=${JSON.stringify(failed[name])}`);
