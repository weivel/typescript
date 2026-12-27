import { afterEach, describe, expect, it } from "vitest";
import { Status } from "../../src/core/index.ts";
import { countedKinds, freeListers, listerAnsweringNullBeside } from "./listers.ts";

afterEach(freeListers);

describe.each(Object.keys(countedKinds))("a counted %s its provider answered as NULL", (name) => {
  const counted = countedKinds[name]!;

  it("reads as empty beside a count of 0", async () => {
    const { lister, events } = listerAnsweringNullBeside(0, counted);

    expect(await lister.list!()).toEqual({ items: counted.empty });
    expect(events).toEqual(["released"]);
  });

  it("refuses the answer, released again, beside a count above 0", async () => {
    const { lister, events } = listerAnsweringNullBeside(2, counted);

    await expect(lister.list!()).rejects.toMatchObject({
      name: "DescribedCallError",
      operation: "list",
      status: Status.OutcomeUnknown,
      detail: expect.stringMatching(/answered items as NULL beside a count of 2/),
    });
    expect(events).toEqual(["released"]);
  });
});
