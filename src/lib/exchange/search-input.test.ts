import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseSearchInput } from "./search-input.ts";

describe("parseSearchInput", () => {
  it("accepts strings and caps their length", () => {
    assert.deepEqual(parseSearchInput({ text: "q", context: "c" }), { text: "q", context: "c" });
    const out = parseSearchInput({ text: "a".repeat(9000), context: "b".repeat(9000) });
    assert.equal(out.text.length, 8000);
    assert.equal(out.context.length, 8000);
  });
  it("rejects missing, blank and non-string text instead of coercing to [object Object]", () => {
    for (const v of [undefined, null, {}, { text: "  " }, { text: {} }, { text: 5 }, { text: ["x"] }]) {
      assert.throws(() => parseSearchInput(v), /Write @search/);
    }
  });
  it("drops non-string context", () => {
    assert.equal(parseSearchInput({ text: "q", context: {} }).context, "");
  });
  it("never cuts a surrogate pair in half", () => {
    const out = parseSearchInput({ text: "a".repeat(7999) + "😀", context: "a".repeat(7999) + "😀" });
    assert.equal(out.text, "a".repeat(7999));
    assert.equal(out.context, "a".repeat(7999));
    assert.equal(parseSearchInput({ text: "a".repeat(7998) + "😀" }).text.length, 8000);
  });
});
