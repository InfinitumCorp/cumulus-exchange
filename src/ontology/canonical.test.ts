import test from "node:test";
import assert from "node:assert/strict";
import { canonicalJson } from "./canonical.ts";

test("canonicalJson sorts keys recursively", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
});
test("canonicalJson is insertion-order independent", () => {
  assert.equal(canonicalJson({ x: 1, y: 2 }), canonicalJson({ y: 2, x: 1 }));
});
test("canonicalJson drops undefined, keeps null, preserves array order", () => {
  assert.equal(canonicalJson({ a: undefined, b: null, c: [2, 1] }), '{"b":null,"c":[2,1]}');
  assert.equal(canonicalJson(undefined), "null");
});
