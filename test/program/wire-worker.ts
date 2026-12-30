import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import koffi from "koffi";
import { readDescription } from "../../src/host/description/reader.ts";
import { loadWireAddon } from "../../src/program/wire/addon.ts";
import { Wire, type WireMirror } from "../../src/program/wire/wire.ts";
import { loadStandard } from "../../src/standard/index.ts";

const { standardPath, addonPath, probePath, waitingAt, connects = 1 } = workerData as { standardPath: string; addonPath: string; probePath: string; waitingAt?: string; connects?: number };
const pointer = (koffi.load(probePath).func("wire_probe_description", "void *", []) as () => object)();
const description = readDescription(pointer);
const addon = loadWireAddon(addonPath);
const standard = loadStandard(standardPath);
const exporter = new Wire(addon, standard, {});
exporter.contract("wire.probe", description, koffi.address(pointer));
const at = process.platform === "win32" ? `\\\\.\\pipe\\weivel-worker-${randomBytes(6).toString("hex")}` : join(mkdtempSync("/tmp/weivel-worker-"), "w");
const secret = randomBytes(32);
const exportId = exporter.listen(["wire.probe"], at, secret) as number;
exporter.provide(exportId, "p", "p", new Map([["wire.probe", { scalars: ({ flags }: { flags: number }) => ({ inverted: ~flags >>> 0, doubled: 0, negated: 0, half: 0, grown: 0 }) }]]));
let mirrored: (mirror: WireMirror) => void = () => {};
const mirror = new Promise<WireMirror>((resolve) => (mirrored = resolve));
const importer: Wire = new Wire(addon, standard, {
  mirror: (offered) => {
    importer.mirrored(offered.id, true);
    mirrored(offered);
  },
});
importer.contract("wire.probe", description, koffi.address(pointer));
importer.connect(at, secret);
const probe = (await mirror).capabilities[0]!.implementation as { scalars(inputs: object): Promise<unknown> };
for (let call = 0; call < 20; call++) {
  await probe.scalars({ flags: call, big: 1, delta: 1, ratio: 1, amount: 1 });
}
if (waitingAt !== undefined) {
  for (let connect = 0; connect < connects; connect++) {
    void importer.connect(waitingAt, secret);
  }
}
parentPort!.postMessage("ready");
