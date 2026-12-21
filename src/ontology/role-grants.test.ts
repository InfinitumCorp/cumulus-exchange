import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRoleGrants, rolesFor } from "./role-grants.ts";

describe("role grants", () => {
  it("parses users and roles", () => {
    const g = parseRoleGrants("u1=ops,risk; u2 = agent ;");
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops", "risk"]);
    assert.deepEqual(rolesFor("u2", g), ["trader", "agent"]);
  });
  it("defaults to trader only", () => {
    assert.deepEqual(rolesFor("nobody", parseRoleGrants(undefined)), ["trader"]);
    assert.deepEqual(rolesFor("u", parseRoleGrants("")), ["trader"]);
  });
  it("ignores unknown roles, duplicates and malformed entries", () => {
    const g = parseRoleGrants("u1=admin,ops,OPS,root;=ops;bad;u3=");
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops"]);
    assert.equal(g.size, 1);
  });
  it("cannot grant trader or arbitrary roles", () => {
    assert.deepEqual(rolesFor("u", parseRoleGrants("u=trader,superuser")), ["trader"]);
  });
});
