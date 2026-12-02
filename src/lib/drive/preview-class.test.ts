import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PREVIEW_CLASSES, isPreviewClass, nameMatches, previewClassFor } from "./preview-class.ts";

describe("previewClassFor", () => {
  it("maps images, PDFs and videos by media type", () => {
    assert.equal(previewClassFor("image/png"), "image");
    assert.equal(previewClassFor("image/svg+xml"), "image");
    assert.equal(previewClassFor("application/pdf"), "pdf");
    assert.equal(previewClassFor("video/mp4"), "video");
  });

  it("ignores the case of the media type", () => {
    assert.equal(previewClassFor("IMAGE/JPEG"), "image");
    assert.equal(previewClassFor("Application/PDF"), "pdf");
  });

  it("maps plain text, CSV and JSON to text", () => {
    assert.equal(previewClassFor("text/plain"), "text");
    assert.equal(previewClassFor("text/csv"), "text");
    assert.equal(previewClassFor("application/json"), "text");
  });

  it("treats a .note file as a note, whatever its media type", () => {
    assert.equal(previewClassFor("application/octet-stream", "minutes.note"), "note");
    assert.equal(previewClassFor("text/plain", "minutes.note"), "note");
  });

  it("falls back to other for anything unrecognised", () => {
    assert.equal(previewClassFor("application/octet-stream"), "other");
    assert.equal(previewClassFor("application/zip", "archive.zip"), "other");
    assert.equal(previewClassFor(""), "other");
  });

  it("does not treat a name that only contains .note as a note", () => {
    assert.equal(previewClassFor("application/octet-stream", "notes.notebook"), "other");
  });
});

describe("isPreviewClass", () => {
  it("accepts every class the server knows about", () => {
    for (const value of PREVIEW_CLASSES) assert.equal(isPreviewClass(value), true, value);
  });

  it("rejects unknown, empty and differently cased values", () => {
    assert.equal(isPreviewClass("exe"), false);
    assert.equal(isPreviewClass(""), false);
    assert.equal(isPreviewClass("Image"), false);
    assert.equal(isPreviewClass("image "), false);
  });
});

describe("nameMatches", () => {
  it("matches everything for an empty or whitespace query", () => {
    assert.equal(nameMatches("Q4 forecast.pdf", ""), true);
    assert.equal(nameMatches("Q4 forecast.pdf", "   "), true);
  });

  it("matches a substring regardless of case", () => {
    assert.equal(nameMatches("Q4 Forecast.pdf", "forecast"), true);
    assert.equal(nameMatches("Q4 Forecast.pdf", "Q4 F"), true);
  });

  it("trims the query before matching", () => {
    assert.equal(nameMatches("budget.csv", "  budget  "), true);
  });

  it("rejects a name that does not contain the query", () => {
    assert.equal(nameMatches("budget.csv", "invoice"), false);
  });
});
