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
test("canonicalJson handles nested arrays of objects and escapes keys", () => {
  assert.equal(canonicalJson([{ b: 1, a: 2 }, [{ z: 0, y: 1 }]]), '[{"a":2,"b":1},[{"y":1,"z":0}]]');
  assert.equal(canonicalJson({ 'a"b': 1 }), '{"a\\"b":1}');
});
test("canonicalJson serialises primitives and empty containers", () => {
  assert.equal(canonicalJson("s"), '"s"');
  assert.equal(canonicalJson(0), "0");
  assert.equal(canonicalJson(false), "false");
  assert.equal(canonicalJson({}), "{}");
  assert.equal(canonicalJson([]), "[]");
});
test("canonicalJson orders numeric-like keys lexicographically and maps array undefined to null", () => {
  assert.equal(canonicalJson({ 10: "a", 2: "b" }), '{"10":"a","2":"b"}');
  assert.equal(canonicalJson([undefined, 1]), "[null,1]");
});
