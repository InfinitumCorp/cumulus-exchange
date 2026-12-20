import assert from "node:assert/strict";
import { test } from "node:test";
import { CLASSIFICATIONS, REGIONS, classificationRank } from "../mil/regions.mjs";

test("classificationRank orders classifications lowest first", () => {
  assert.deepEqual([...CLASSIFICATIONS], ["unclassified", "cui", "restricted"]);
  CLASSIFICATIONS.forEach((c, i) => assert.equal(classificationRank(c), i));
  assert.ok(classificationRank("cui") > classificationRank("unclassified"));
});

test("classificationRank rejects unknown, wrong-case and non-string values", () => {
  for (const bad of ["secret", "CUI", "", " cui", undefined, null, 1]) {
    assert.throws(() => classificationRank(bad), /Unknown classification/);
  }
});

test("REGIONS and CLASSIFICATIONS are frozen", () => {
  assert.ok(Object.isFrozen(REGIONS));
  assert.ok(Object.isFrozen(CLASSIFICATIONS));
  for (const r of Object.values(REGIONS)) assert.ok(Object.isFrozen(r));
});

test("only gov-isolated cannot host an edge node", () => {
  for (const [name, r] of Object.entries(REGIONS)) {
    assert.equal(r.edge, name !== "gov-isolated", name);
    assert.match(r.residency, /^sovereign-/);
  }
});
