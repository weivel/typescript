import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import koffi from "koffi";
import { describe, expect, it } from "vitest";
import { sharedLibraryFileName, Status } from "../../src/core/index.ts";
import { readDescription, type Description } from "../../src/host/description/reader.ts";
import { readStagedPart, StagedFormError, StagedReader, StagedWriter, writeStagedPart, type StagedPart, type StagedReferences } from "../../src/program/wire/staged.ts";
import { realStandard } from "../real-standard.ts";

interface StagedVector {
  readonly id: string;
  readonly given: { readonly contract: string; readonly operation: string; readonly part: StagedPart; readonly staged: string };
  readonly then: { readonly staged?: string; readonly refused: boolean };
}

const vectorDirectory = join(import.meta.dirname, "..", "..", "siblings", "conformance", "vectors", "standard", "wire");
const probePath = join(import.meta.dirname, "..", "..", "native", "test", sharedLibraryFileName("weivel_standard_wire_probe"));

const stagedVectors: StagedVector[] = readdirSync(vectorDirectory)
  .filter((name) => name.endsWith(".json"))
  .map((name) => JSON.parse(readFileSync(join(vectorDirectory, name), "utf8")) as StagedVector & { given: { staged?: string } })
  .filter((vector) => typeof vector.given.staged === "string");

const probe = koffi.load(probePath);
const standard = realStandard();
const descriptions = new Map<string, Description>();

/** The contract's description, as the kit's probe library publishes it, checked by the standard before it is read. */
function contract(name: string): Description {
  const known = descriptions.get(name);
  if (known !== undefined) {
    return known;
  }
  const pointer = (probe.func(`wire_${name}_description`, "void *", []) as () => object)();
  expect(standard.checkDescription(pointer, null).status).toBe(Status.Ok);
  const read = readDescription(pointer);
  descriptions.set(name, read);
  return read;
}

/** References read back as what they name, so a part written again names the same references. */
const references: StagedReferences = {
  referenceOf: (kind, value) => (kind === "definition" ? (value as { reference: bigint }).reference : (value as bigint)),
  objectOf: (kind, reference, _type, definition) => (kind === "definition" ? definition : reference),
};

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** NULL as null whatever its kind, so a part writes back as it was read: the form keeps NULL apart from empty. */
const keptApart = (): null => null;

describe("the kit's staged vectors", () => {
  it("are read", () => {
    expect(stagedVectors.length).toBeGreaterThanOrEqual(14);
  });

  it.each(stagedVectors.map((vector) => [vector.id, vector] as const))("%s reads and writes back as the vector states", (_id, vector) => {
    const description = contract(vector.given.contract);
    const operation = description.operations.findIndex((candidate) => candidate.name === vector.given.operation);
    const staged = Buffer.from(vector.given.staged, "hex");
    const read = (): Record<string, unknown> => readStagedPart(description, operation, vector.given.part, new StagedReader(staged), references, true, keptApart);
    if (vector.then.refused) {
      expect(read).toThrow(StagedFormError);
      return;
    }
    const writer = new StagedWriter(8);
    writeStagedPart(description, operation, vector.given.part, read(), writer, references);
    expect(hex(writer.bytes)).toBe(vector.then.staged);
  });
});
