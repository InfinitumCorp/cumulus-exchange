import assert from "node:assert/strict";
import { test } from "node:test";
import { openedMediaType, previewClassFor } from "./preview-class.ts";

test("opened sealed files get a renderable type from their name", () => {
  assert.equal(openedMediaType("report.PDF", "pdf"), "application/pdf");
  assert.equal(openedMediaType("clip.mp4", "video"), "video/mp4");
  assert.equal(openedMediaType("photo.jpeg", "image"), "image/jpeg");
  assert.equal(openedMediaType("notes.csv", "text"), "text/csv");
  assert.equal(openedMediaType("todo.note", "note"), "text/plain");
  assert.equal(openedMediaType("clip.mp4", null), "video/mp4");
});

test("script-capable or unknown names stay octet-stream", () => {
  for (const name of ["page.html", "logo.svg", "feed.xml", "noextension", "trailing."]) {
    assert.equal(openedMediaType(name, "image"), "application/octet-stream");
    assert.equal(openedMediaType(name, null), "application/octet-stream");
  }
});

test("a name that disagrees with the stored preview class stays octet-stream", () => {
  assert.equal(openedMediaType("evil.pdf", "image"), "application/octet-stream");
  assert.equal(openedMediaType("a.png", "video"), "application/octet-stream");
  assert.equal(openedMediaType("a.png", "other"), "image/png");
});

test("previewClassFor keeps its mapping", () => {
  assert.equal(previewClassFor("application/pdf"), "pdf");
  assert.equal(previewClassFor("text/plain", "x.note"), "note");
});
