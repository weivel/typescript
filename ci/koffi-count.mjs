// node ci/koffi-count.mjs <runs> : koffi and Node alone, no weivel code
import { spawnSync } from "node:child_process"; import { resolve } from "node:path";
for (const views of [0, 3000]) { let assertion = 0; let other = 0;
  for (let run = 0; run < Number(process.argv[2]); run++) { const ran = spawnSync(process.execPath, ["--expose-gc", "ci/koffi-exit.mjs", resolve("package.json"), String(views), "10"], { encoding: "utf8", timeout: 60_000 });
    if (ran.stderr.includes("UV_HANDLE_CLOSING")) assertion++; else if (ran.status !== 0) { other++; if (other === 1) console.log(ran.status, ran.stderr.slice(0, 300)); } }
  console.log(`RESULT koffi alone node=${process.version} views=${views} assertion=${assertion} other=${other} of ${process.argv[2]}`); }
