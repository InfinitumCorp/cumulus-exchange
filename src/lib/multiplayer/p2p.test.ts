import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultIceServers } from "./p2p.ts";

test("defaultIceServers falls back to two public STUN servers when no env is injected (non-Vite runtime)", () => {
  const servers = defaultIceServers();
  assert.equal(servers.length, 1);
  assert.deepEqual(servers[0].urls, ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"]);
});
