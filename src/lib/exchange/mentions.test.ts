import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mentionIn } from "./mentions.ts";

describe("mentionIn", () => {
  it("detects each assistant mention", () => {
    assert.equal(mentionIn("@conjure will it rain"), "conjure");
    assert.equal(mentionIn("hey @SCALVS do this"), "scalvs");
    assert.equal(mentionIn("@scalus do this"), "scalvs");
    assert.equal(mentionIn("＠scalvs fullwidth"), "scalvs");
    assert.equal(mentionIn("＠conjure fullwidth"), "conjure");
    assert.equal(mentionIn("＠@conjure doubled"), null);
    assert.equal(mentionIn("(@search) news"), "search");
  });

  it("prefers @conjure, then @scalvs, then @search", () => {
    assert.equal(mentionIn("@search @scalvs @conjure"), "conjure");
    assert.equal(mentionIn("@search then @scalvs"), "scalvs");
  });

  it("ignores emails, paths, domains, longer words and @openclaw", () => {
    assert.equal(mentionIn("mail me@conjure.com"), null);
    assert.equal(mentionIn("see a@search"), null);
    assert.equal(mentionIn("visit @search.io today"), null);
    assert.equal(mentionIn("@scalvsx run"), null);
    assert.equal(mentionIn("@search-bar"), null);
    assert.equal(mentionIn("/@conjure"), null);
    assert.equal(mentionIn("@openclaw do it"), null);
    assert.equal(mentionIn("no mention here"), null);
  });

  it("still matches a mention ending a sentence", () => {
    assert.equal(mentionIn("ask @conjure."), "conjure");
    assert.equal(mentionIn("ask @search, please"), "search");
  });
});
