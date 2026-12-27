import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { syncDesign } from "./sync-design.ts";

describe("syncDesign", () => {
  it("stays deferred and names every client platform", () => {
    const d = syncDesign();
    assert.equal(d.status, "deferred");
    assert.deepEqual(d.platforms, ["desktop", "ios", "android", "offline"]);
  });

  it("states that sealed bytes are the only thing an offline cache may hold", () => {
    assert.match(syncDesign().reason, /sealed bytes/);
  });

  it("returns a fresh object so callers cannot mutate shared state", () => {
    const a = syncDesign();
    a.platforms.push("desktop");
    assert.equal(syncDesign().platforms.length, 4);
  });
});
