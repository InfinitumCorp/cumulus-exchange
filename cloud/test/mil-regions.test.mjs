import assert from "node:assert/strict";
import { test } from "node:test";
import { CLASSIFICATIONS, REGIONS, classificationRank } from "../mil/regions.mjs";

test("regions are frozen and only gov-isolated refuses an edge node", () => {
  assert.equal(Object.isFrozen(REGIONS), true);
  for (const region of Object.values(REGIONS)) assert.equal(Object.isFrozen(region), true);
  assert.deepEqual(
    Object.entries(REGIONS).filter(([, r]) => !r.edge).map(([name]) => name),
    ["gov-isolated"],
  );
  assert.equal(new Set(Object.values(REGIONS).map((r) => r.residency)).size, Object.keys(REGIONS).length);
});

test("classification ranks ascend and the list is frozen", () => {
  assert.equal(Object.isFrozen(CLASSIFICATIONS), true);
  assert.deepEqual(CLASSIFICATIONS.map(classificationRank), [0, 1, 2]);
  assert.ok(classificationRank("cui") > classificationRank("unclassified"));
  assert.ok(classificationRank("restricted") > classificationRank("cui"));
});

test("classificationRank rejects unknown, wrong-case and non-string values", () => {
  for (const bad of ["secret", "CUI", "", " cui", undefined, null, 1, "length"]) {
    assert.throws(() => classificationRank(bad), /Unknown classification/);
  }
});
