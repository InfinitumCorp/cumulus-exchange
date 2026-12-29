import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRoleGrants, rolesFor } from "./role-grants.ts";

describe("role grants", () => {
  it("user ids are case-sensitive and trimmed", () => {
    const g = parseRoleGrants("  Alice =ops");
    assert.deepEqual(rolesFor("Alice", g), ["trader", "ops"]);
    assert.deepEqual(rolesFor("alice", g), ["trader"]);
  });
  it("parses users and roles", () => {
    const g = parseRoleGrants("u1=ops,risk; u2 = agent ;");
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops", "risk"]);
    assert.deepEqual(rolesFor("u2", g), ["trader", "agent"]);
  });
  it("whitespace-only input and empty role lists grant nothing", () => {
    assert.equal(parseRoleGrants("   ;  ; ").size, 0);
    const g = parseRoleGrants("u1=;u2= , ;=ops");
    assert.equal(g.size, 0);
    assert.deepEqual(rolesFor("u1", g), ["trader"]);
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

describe("role grants edge cases", () => {
  it("later entry for the same user replaces the earlier one", () => {
    const g = parseRoleGrants("u1=ops;u1=risk");
    assert.deepEqual(rolesFor("u1", g), ["trader", "risk"]);
  });
  it("prototype-like user ids get no elevated roles", () => {
    const g = parseRoleGrants("u1=ops");
    assert.deepEqual(rolesFor("__proto__", g), ["trader"]);
    assert.deepEqual(rolesFor("constructor", g), ["trader"]);
  });
});

describe("role grants through the HTTP handler", () => {
  async function build(raw: string | undefined) {
    const { OntologyService, createOntologyHttpHandler } = await import("./agent-api.ts");
    const service = OntologyService.seeded({ now: () => new Date("2026-12-21T12:00:00.000Z") });
    for (const id of ["a1", "a2"]) {
      service.store.upsert("Account", {
        account_id: id,
        display_name: `Acct ${id}`,
        email: `${id}@example.test`,
        tier: "retail",
        status: "active",
        created_at: "2026-12-01T00:00:00Z",
      });
    }
    const grants = parseRoleGrants(raw);
    // Same shape as src/routes/api/ontology/$.ts: id from the (test) session,
    // roles only from server-side grants, never from the request.
    const handle = createOntologyHttpHandler(service, {
      authenticate: (req) => {
        const id = req.headers.get("x-test-user");
        return id ? { id, roles: rolesFor(id, grants), attributes: { account_id: id === "a1" ? "a1" : id } } : null;
      },
    });
    const search = async (user: string, headers: Record<string, string> = {}) => {
      const res = await handle(
        new Request("http://localhost/api/ontology/tools/ontology_search", {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-user": user, ...headers },
          body: JSON.stringify({ objectType: "Account" }),
        }),
      );
      return { status: res.status, body: ((await res.json()) as { result?: { total?: number } }).result ?? {} as { total?: number } };
    };
    return { search };
  }

  it("a plain signed-in user is a trader and sees only their own account", async () => {
    const { search } = await build(undefined);
    const r = await search("a1");
    assert.equal(r.status, 200);
    assert.equal(r.body.total, 1);
  });

  it("a granted ops user sees every account row", async () => {
    const { search } = await build("ops-user=ops");
    const r = await search("ops-user");
    assert.equal(r.status, 200);
    assert.equal(r.body.total, 2);
  });

  it("a role header or claim in the request cannot elevate a user", async () => {
    const { search } = await build(undefined);
    const r = await search("a1", { "x-roles": "ops", "x-ontology-roles": "ops,risk" });
    assert.equal(r.body.total, 1);
  });

  it("an unauthenticated request is rejected with 401", async () => {
    const { search } = await build("a1=ops");
    const res = await search("");
    assert.equal(res.status, 401);
  });
});

describe("parseRoleGrants hardening", () => {
  it("ignores unknown/admin roles, dedupes, lowercases and tolerates junk", () => {
    const g = parseRoleGrants(" u1 = OPS, ops ,admin,root ;;=ops; noeq ; u2=admin ; __proto__=risk");
    assert.deepEqual(g.get("u1"), ["ops"]);
    assert.equal(g.has("u2"), false);
    assert.equal(g.has("noeq"), false);
    assert.deepEqual(rolesFor("__proto__", g), ["trader", "risk"]);
    assert.deepEqual(rolesFor("nobody", g), ["trader"]);
  });
  it("dedupes roles, lowercases them and rejects unknown roles like admin", () => {
    const g = parseRoleGrants("u1=OPS,ops,admin,Risk");
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops", "risk"]);
    assert.deepEqual(rolesFor("nobody", g), ["trader"]);
  });
  it("a repeated user entry: last valid entry wins, an all-invalid one is ignored", () => {
    const g = parseRoleGrants("u1=ops;u1=risk;u1=admin");
    assert.deepEqual(rolesFor("u1", g), ["trader", "risk"]);
  });
});

describe("parseRoleGrants malformed separators", () => {
  it("splits on the first '=' only, so 'ops=risk' is an unknown role and grants nothing", () => {
    const g = parseRoleGrants("u1=ops=risk;u2=ops,,risk;u3=,");
    assert.equal(g.has("u1"), false);
    assert.deepEqual(rolesFor("u2", g), ["trader", "ops", "risk"]);
    assert.equal(g.has("u3"), false);
  });
});

describe("parseRoleGrants input edge cases", () => {
  it("returns empty grants for null/undefined/blank input and only the implicit trader role", () => {
    for (const raw of [undefined, null, "", "   ", ";;;"]) {
      const g = parseRoleGrants(raw);
      assert.equal(g.size, 0);
      assert.deepEqual(rolesFor("anyone", g), ["trader"]);
    }
  });
  it("does not let a user id be matched by case or surrounding whitespace at lookup", () => {
    const g = parseRoleGrants("Alice=ops");
    assert.deepEqual(rolesFor("Alice", g), ["trader", "ops"]);
    assert.deepEqual(rolesFor("alice", g), ["trader"]);
    assert.deepEqual(rolesFor(" Alice", g), ["trader"]);
  });
});

describe("parseRoleGrants role filtering", () => {
  it("dedupes roles within an entry and never grants the implicit trader role twice", () => {
    const g = parseRoleGrants("u1=ops,OPS, ops ,trader,risk");
    assert.deepEqual(g.get("u1"), ["ops", "risk"]);
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops", "risk"]);
  });
  it("handles prototype-like user ids as plain keys", () => {
    const g = parseRoleGrants("__proto__=ops;constructor=agent");
    assert.deepEqual(rolesFor("__proto__", g), ["trader", "ops"]);
    assert.deepEqual(rolesFor("constructor", g), ["trader", "agent"]);
    assert.deepEqual(rolesFor("toString", g), ["trader"]);
  });
  it("a later entry with only unknown roles keeps the earlier valid grant", () => {
    const g = parseRoleGrants("u1=ops;u1=admin,root");
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops"]);
  });

  it("an entry with an empty user id before '=' grants nothing", () => {
    const g = parseRoleGrants("=ops; =risk;u2=agent");
    assert.equal(g.size, 1);
    assert.deepEqual(rolesFor("u2", g), ["trader", "agent"]);
    assert.deepEqual(rolesFor("", g), ["trader"]);
  });

  it("handles several users with trailing separators and mixed-case roles", () => {
    const g = parseRoleGrants("u1= OPS , Risk ;u2=agent;;");
    assert.equal(g.size, 2);
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops", "risk"]);
    assert.deepEqual(rolesFor("u2", g), ["trader", "agent"]);
  });
  it("rolesFor returns a fresh array so callers cannot mutate stored grants", () => {
    const g = parseRoleGrants("u1=ops");
    const first = rolesFor("u1", g);
    first.push("risk");
    first.length = 0;
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops"]);
    assert.deepEqual(rolesFor("nobody", g), ["trader"]);
  });
  it("an explicit 'trader' grant is ignored and not duplicated", () => {
    const g = parseRoleGrants("u1=trader,ops");
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops"]);
    assert.equal(parseRoleGrants("u2=trader").size, 0);
  });
  it("a repeated user entry is replaced by the last one, not merged", () => {
    const g = parseRoleGrants("u1=ops;u1=risk");
    assert.deepEqual(rolesFor("u1", g), ["trader", "risk"]);
  });
  it("splits on the first '=' only so later '=' makes the role unknown", () => {
    const g = parseRoleGrants("u1=ops=risk");
    assert.equal(g.size, 0);
    assert.deepEqual(rolesFor("u1", g), ["trader"]);
  });
  it("trims ids and treats prototype-like ids as plain keys", () => {
    const g = parseRoleGrants("  u1  =ops;__proto__=risk;constructor=agent");
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops"]);
    assert.deepEqual(rolesFor("__proto__", g), ["trader", "risk"]);
    assert.deepEqual(rolesFor("constructor", g), ["trader", "agent"]);
    assert.deepEqual(rolesFor("toString", g), ["trader"]);
    assert.equal(({} as Record<string, unknown>).risk, undefined);
  });
  it("role names are case-insensitive, deduped, and null/undefined input grants nothing", () => {
    const g = parseRoleGrants("u1=OPS, Ops ,Risk,ops,bogus");
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops", "risk"]);
    assert.equal(parseRoleGrants(undefined).size, 0);
    assert.equal(parseRoleGrants(null).size, 0);
    assert.equal(parseRoleGrants("").size, 0);
  });
  it("user ids are case-sensitive and entries without '=' or ids are skipped", () => {
    const g = parseRoleGrants("U1=ops;u1=risk;=ops;noequals;;  ; u3=");
    assert.deepEqual(rolesFor("U1", g), ["trader", "ops"]);
    assert.deepEqual(rolesFor("u1", g), ["trader", "risk"]);
    assert.equal(g.size, 2);
    assert.equal(g.has(""), false);
    assert.equal(g.has("u3"), false);
  });
  it("tolerates tabs/newlines around entries and roles; whitespace-only role lists grant nothing", () => {
    const g = parseRoleGrants("\tu1\t=\tops\t,\trisk\n;\nu2 = \t ; u3=agent\n");
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops", "risk"]);
    assert.deepEqual(rolesFor("u3", g), ["trader", "agent"]);
    assert.equal(g.has("u2"), false);
  });
  it("never grants an explicit 'trader' or admin-like role beyond the whitelist", () => {
    const g = parseRoleGrants("u1=trader,admin,root,ops;u2=trader");
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops"]);
    assert.equal(g.has("u2"), false);
    assert.deepEqual(rolesFor("u2", g), ["trader"]);
  });

  it("rolesFor never mutates the grants map and returns a fresh array", () => {
    const g = parseRoleGrants("u1=ops");
    const a = rolesFor("u1", g);
    a.push("admin");
    assert.deepEqual(rolesFor("u1", g), ["trader", "ops"]);
    assert.deepEqual(g.get("u1"), ["ops"]);
  });
});
