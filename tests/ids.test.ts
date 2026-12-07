import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asEntryId, InvalidIdError, parseStepId } from "../src/domain/ids.js";

describe("Branded IDs", () => {
  it("parses numeric stepId from bare digits and form render URI", () => {
    assert.equal(parseStepId("41090368"), "41090368");
    assert.equal(
      parseStepId("https://form.sjtu.edu.cn/infoplus/form/41090368/render"),
      "41090368",
    );
    assert.equal(parseStepId("https://form.sjtu.edu.cn/infoplus/form/41090368/render?foo=bar"), "41090368");
  });

  it("rejects UUIDs passed as stepId with helpful message", () => {
    assert.throws(
      () => parseStepId("018003ba-1111-2222-3333-444455556666"),
      (err: unknown) => err instanceof InvalidIdError && err.message.includes("instanceId"),
    );
  });

  it("accepts numeric entryId and rejects UUIDs to prevent 10005 ACCESS_DENIED", () => {
    assert.equal(asEntryId(21847712), "21847712");
    assert.equal(asEntryId("21847712"), "21847712");
    assert.throws(
      () => asEntryId("f2bdb32b-1111-2222-3333-444455556666"),
      (err: unknown) => err instanceof InvalidIdError && err.message.includes("10005"),
    );
  });
});
