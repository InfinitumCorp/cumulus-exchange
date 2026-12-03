import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CONJURE_MENTION, SCALVS_MENTION, SEARCH_MENTION, mentionIn } from "./mentions.ts";

describe("catalog search mentions", () => {
  it("routes each assistant from its own trigger", () => {
    assert.equal(mentionIn("@conjure next quarter demand"), "conjure");
    assert.equal(mentionIn("@scalvs price this dataset"), "scalvs");
    assert.equal(mentionIn("@scalus price this dataset"), "scalvs");
    assert.equal(mentionIn("@search Sentinel pricing"), "search");
  });

  it("matches triggers case-insensitively and after punctuation or at the start", () => {
    assert.equal(mentionIn("@SCALVS hi"), "scalvs");
    assert.equal(mentionIn("@Search hi"), "search");
    assert.equal(mentionIn("(@conjure) hi"), "conjure");
    assert.equal(mentionIn("hi,@search"), "search");
  });

  it("gives @conjure priority when a message names more than one assistant", () => {
    assert.equal(mentionIn("@scalvs and @conjure"), "conjure");
    assert.equal(mentionIn("@search then @conjure"), "conjure");
    assert.equal(mentionIn("@search and @scalvs"), "scalvs");
  });

  it("accepts the fullwidth at sign for scalvs and search", () => {
    assert.equal(mentionIn("＠scalvs hi"), "scalvs");
    assert.equal(mentionIn("＠search погода"), "search");
  });

  it("does not match a trigger inside a word, address, path or longer name", () => {
    assert.equal(mentionIn("write to me@search.app"), null);
    assert.equal(mentionIn("see file@conjure"), null);
    assert.equal(mentionIn("open ./@scalvs"), null);
    assert.equal(mentionIn("@searching the web"), null);
    assert.equal(mentionIn("@search-tools"), null);
    assert.equal(mentionIn("@scalvsx"), null);
    assert.equal(mentionIn("@conjured"), null);
    assert.equal(mentionIn("@scalvs.js is a file"), null);
  });

  it("does not treat other assistants or plain text as a trigger", () => {
    assert.equal(mentionIn("@openclaw do it"), null);
    assert.equal(mentionIn("search the catalog for prices"), null);
    assert.equal(mentionIn(""), null);
  });

  it("pins the current conjure trigger, which accepts only the ASCII at sign", () => {
    // The scalvs and search triggers also take the fullwidth at sign (＠). The conjure
    // trigger does not. It is a live forecast call, so widening it is a product decision.
    assert.ok(CONJURE_MENTION.test("@conjure hi"));
    assert.equal(CONJURE_MENTION.test("＠conjure hi"), false);
    assert.equal(mentionIn("＠conjure hi"), null);
  });

  it("exposes the three regexes for callers that need one trigger", () => {
    assert.ok(SCALVS_MENTION.test("@scalvs"));
    assert.ok(SEARCH_MENTION.test("@search"));
    assert.ok(CONJURE_MENTION.test("@conjure"));
  });
});
