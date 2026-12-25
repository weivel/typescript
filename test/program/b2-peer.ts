import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import koffi from "koffi";
import { bindDefinitionSynchronously } from "../../src/host/index.ts";
import { readDescription } from "../../src/host/description/reader.ts";
import { loadWireAddon } from "../../src/program/wire/addon.ts";
import { Wire, type WireMirror } from "../../src/program/wire/wire.ts";
import { loadStandard } from "../../src/standard/index.ts";

const [standardPath, addonPath, probePath, endA, secretHex, mode] = process.argv.slice(2) as [string, string, string, string, string, string | undefined];
const pointer = (koffi.load(probePath).func("wire_probe_description", "void *", []) as () => object)();
const description = readDescription(pointer);
let mirror: WireMirror | undefined;
let mirrored: () => void = () => {};
const listed = new Promise<void>((resolve) => (mirrored = resolve));
const wire: Wire = new Wire(loadWireAddon(addonPath), loadStandard(standardPath), {
  mirror: (offered) => {
    wire.mirrored(offered.id, true);
    mirror = offered;
    mirrored();
  },
  withdrawn: (id) => wire.forget(id),
});
wire.contract("wire.probe", description, koffi.address(pointer));
const endB = process.platform === "win32" ? `\\\\.\\pipe\\weivel-b2-${randomBytes(6).toString("hex")}` : join(mkdtempSync("/tmp/weivel-b2-"), "b");
const secret = Buffer.from(secretHex, "hex");
const exportB = wire.listen(["wire.probe"], endB, secret) as number;
wire.provide(
  exportB,
  "pb",
  "pb",
  new Map([
    [
      "wire.probe",
      {
        scalars: async ({ flags }: { flags: number }) => {
          await Promise.resolve();
          if (mode === "synchronous") {
            const slot = koffi.alloc("uint64_t", 1) as object;
            new DataView(koffi.view(slot, 8)).setBigUint64(0, wire.standIn(mirror!.capabilities[0]!.entry)!, true);
            const standIn = bindDefinitionSynchronously(koffi.decode(slot, "void *") as object, pointer);
            koffi.free(slot);
            return { ...(standIn.scalars!({ flags, big: 1, delta: 1, ratio: 1, amount: 1 }) as object) };
          }
          const back = mirror!.capabilities[0]!.implementation as { scalars(inputs: object): Promise<object> };
          return { ...(await back.scalars({ flags, big: 1, delta: 1, ratio: 1, amount: 1 })) };
        },
      },
    ],
  ]),
);
wire.connect(endA, secret);
await listed;
process.stdout.write(`${endB}\n`);
process.stdin.on("end", () => process.exit(0)).resume();
