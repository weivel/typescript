import { createRequire } from "node:module"; import { pathToFileURL } from "node:url";
const root = process.argv[2]; const { build } = createRequire(root + "/package.json")("esbuild");
await build({ entryPoints: [root + "/test/program/told-worker.ts"], outfile: root + "/build/tests/told-worker.mjs", bundle: true, format: "esm", platform: "node", target: "node22", external: ["koffi"], logLevel: "warning" });
