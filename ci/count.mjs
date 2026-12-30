// node ci/count.mjs <runs> <at once> <minutes> <pause or none> <name=root>... : told-worker's late scene, the trees in turn
import { spawn } from "node:child_process"; import { resolve } from "node:path"; import { pathToFileURL } from "node:url";
const [runs, atOnce, minutes, pause, ...trees] = process.argv.slice(2);
const counts = Object.fromEntries(trees.map((tree) => [tree.split("=")[0], { runs: 0, assertion: 0, other: 0 }]));
const until = Date.now() + Number(minutes) * 60_000; let next = 0; const others = [];
function one(name, given) { const root = resolve(given).replaceAll("\\", "/");
  return new Promise((done) => {
    const flags = pause === "none" ? [] : ["--import", pathToFileURL(resolve("ci/prelude.mjs")).href];
    const child = spawn(process.execPath, [...flags, `${root}/build/tests/told-worker.mjs`, `${root}/native/weivel_standard.dll`, `${root}/native/weivel_addon.node`, "late", "10"],
      { stdio: ["ignore", "pipe", "pipe"], env: pause === "none" ? process.env : { ...process.env, WIDEN: pause, WIDEN_KOFFI: resolve(root, "package.json") } });
    let said = ""; let out = ""; child.stderr.on("data", (data) => (said += data)); child.stdout.on("data", (data) => (out += data));
    const limit = setTimeout(() => child.kill(), 60_000);
    child.on("close", (code) => { clearTimeout(limit); const count = counts[name]; count.runs++;
      if (said.includes("UV_HANDLE_CLOSING")) count.assertion++; else if (code !== 0 || !out.includes('"refusedAlone":10')) { count.other++; others.push(`${name} ${code} ${said.slice(0, 300)} ${out}`); } done(); });
  });
}
async function lane() { while (next < Number(runs) * trees.length && Date.now() < until) { const at = next++; const [name, root] = trees[at % trees.length].split("="); await one(name, root); if (at % 600 === 0) console.log(at, JSON.stringify(counts)); } }
await Promise.all(Array.from({ length: Number(atOnce) }, lane));
console.log(`RESULT pause=${pause} node=${process.version}`, JSON.stringify(counts)); others.slice(0, 5).forEach((said) => console.log("OTHER", said));
