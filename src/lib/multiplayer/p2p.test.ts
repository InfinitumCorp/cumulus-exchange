import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultIceServers } from "./p2p.ts";

describe("defaultIceServers", () => {
  it("falls back to two independent public STUN providers when no override is set", () => {
    // Under plain node `import.meta.env` is undefined; that must not throw.
    const servers = defaultIceServers();
    assert.equal(servers.length, 1);
    const urls = servers[0].urls as string[];
    assert.deepEqual(urls, ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"]);
  });
});
