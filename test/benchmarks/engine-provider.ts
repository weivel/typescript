import { serveProbeOverTheWire } from "../../src/benchmarks/engine.ts";

const [standardLibraryPath, wireAddonPath, probeLibraryPath, endpoint, secretHex] = process.argv.slice(2) as [string, string, string, string, string];
await serveProbeOverTheWire(endpoint, secretHex, { standardLibraryPath, wireAddonPath, probeLibraryPath });
