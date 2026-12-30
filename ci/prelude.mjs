import { createRequire } from "node:module"; import { isMainThread } from "node:worker_threads";
if (isMainThread && process.env.WIDEN !== undefined) {
  const koffi = createRequire(process.env.WIDEN_KOFFI)("koffi");
  const dll = koffi.load(import.meta.dirname + "/widen.dll");
  if (!dll.func("int widen(int)")(Number(process.env.WIDEN))) throw new Error("no hook");
  const seen = dll.func("int seen(void)"); process.on("exit", () => process.stderr.write(`windows ${seen()}\n`));
}
