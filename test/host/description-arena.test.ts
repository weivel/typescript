import koffi from "koffi";
import { describe, expect, it } from "vitest";
import { KoffiMemory } from "../../src/host/description/arena.ts";

const blockBytes = 64;

describe("the memory of a call koffi makes", () => {
  it("is zeroed, also where an earlier call wrote", () => {
    const dirty = new Uint8Array(blockBytes).fill(0xff);
    for (let round = 0; round < 200; round++) {
      const earlier = new KoffiMemory();
      for (let block = 0; block < 10; block++) {
        earlier.bytes(dirty);
      }
      earlier.free();

      const memory = new KoffiMemory();
      const allocated = koffi.decode(memory.allocate(blockBytes), 0, "uint8_t", blockBytes) as Uint8Array;

      expect(allocated.every((byte) => byte === 0)).toBe(true);
      memory.free();
    }
  });
});
