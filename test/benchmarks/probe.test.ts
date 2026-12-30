import { it } from "vitest";
import { cpus } from "node:os";
import { benchmarkBlockingCall, benchmarkDescribedCall } from "../../src/benchmarks/probing.ts";
import { summarise } from "../../src/benchmarks/index.ts";
import { describedLibraryPath, echoLibraryPath } from "../host/world.ts";
import { coreLibraryPath } from "../real-core.ts";
import { standardLibraryPath } from "../real-standard.ts";
const base = { coreLibraryPath, echoLibraryPath, describedLibraryPath, standardLibraryPath };
const spin = (ns: number) => { const end = process.hrtime.bigint() + BigInt(ns); while (process.hrtime.bigint() < end); };
const engine = "Bun" in globalThis ? "bun" : "node";
const label = process.env.PROBE_LABEL ?? "alone";
const med = (v: number[]) => summarise(v).median;
function line(kind: string, added: number, reference: string, over: [string, string][]) {
  const p = (globalThis as any).probe as Record<string, number[]>;
  const f = (n: string) => { const s = summarise(p[n]!); return `${n}=${[s.minimum, s.lowerQuartile, s.median, s.upperQuartile].map((v) => (v / 1000).toFixed(2)).join("/")}`; };
  const r = over.map(([a, b]) => `${a}:${b} mem=${(process.memoryUsage().rss / 1e6).toFixed(0)} round=${med(p[a]!.map((v, i) => v / p[b]![i]!)).toFixed(4)} med=${(med(p[a]!) / med(p[b]!)).toFixed(4)} q1=${(summarise(p[a]!).lowerQuartile / summarise(p[b]!).lowerQuartile).toFixed(4)} min=${(summarise(p[a]!).minimum / summarise(p[b]!).minimum).toFixed(4)}`);
  console.log(`PROBE ${process.platform} ${engine} ${label} ${kind} +${added} | ${Object.keys(p).map(f).join(" ")} | ${r.join(" | ")}`);
}
it("probe", { timeout: 900_000 }, async () => {
  console.log(`PROBE cpu ${cpus().length} x ${cpus()[0]?.model}`);
  for (let n = 0; n < Number(process.env.PROBE_N ?? 3); n++) {
    for (const added of (process.env.PROBE_D ?? "0").split(",").filter(Boolean).map(Number)) {
      await benchmarkDescribedCall({ ...base, ...(added ? { decorate: (name, path) => (name === "weivelCall" ? (c) => (spin(added), path(c)) : path) } : {}) });
      line("described", added, "bareCall", [["weivelCall", "bareCall"], ["bareAgain", "bareCall"], ["echoCall", "bareCall"]]);
    }
    for (const added of (process.env.PROBE_B ?? "0").split(",").filter(Boolean).map(Number)) {
      await benchmarkBlockingCall({ ...base, ...(added ? { decorate: (name, path) => (name === "weivelCall" ? (c) => (spin(added), path(c)) : path) } : {}) });
      line("blocking", added, "bareCall", [["weivelCall", "bareCall"], ["weivelCall", "roundTrip"], ["roundTripAgain", "roundTrip"]]);
    }
  }
});
