import { describe, it } from "vitest";
import { readLayerVector } from "../../src/conformance/index.ts";
import { hostTestTimeout, judgeHostVector } from "../program/world.ts";
import { layerVectorDirectory } from "./kit.ts";

/** Runs the kit's vector and its exporter in this process, each against a `stub-host` of its own. */
function judge(id: string): Promise<void> {
  return judgeHostVector(readLayerVector(layerVectorDirectory, id));
}

describe("host/wire/a-mirror-provider-answers", () => {
  it("runs as the vector states", () => judge("host/wire/a-mirror-provider-answers"), hostTestTimeout);
});

describe("host/wire/a-stream-is-read-to-its-end", () => {
  it("runs as the vector states", () => judge("host/wire/a-stream-is-read-to-its-end"), hostTestTimeout);
});

describe("host/wire/a-cancel-reaches-a-blocking-call-in-flight", () => {
  it("runs as the vector states", () => judge("host/wire/a-cancel-reaches-a-blocking-call-in-flight"), hostTestTimeout);
});

describe("host/wire/the-provider-closing-fails-a-pending-call-and-withdraws-the-mirror", () => {
  it("runs as the vector states", () => judge("host/wire/the-provider-closing-fails-a-pending-call-and-withdraws-the-mirror"), hostTestTimeout);
});

describe("host/wire/a-dropped-connection-cancels-the-wait-it-serves", () => {
  it("runs as the vector states", () => judge("host/wire/a-dropped-connection-cancels-the-wait-it-serves"), hostTestTimeout);
});

describe("host/wire/a-dropped-connection-releases-its-handles", () => {
  it("runs as the vector states", () => judge("host/wire/a-dropped-connection-releases-its-handles"), hostTestTimeout);
});

describe("host/wire/a-wrong-secret-imports-nothing", () => {
  it("runs as the vector states", () => judge("host/wire/a-wrong-secret-imports-nothing"), hostTestTimeout);
});
