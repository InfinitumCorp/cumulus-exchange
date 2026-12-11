// @ts-check

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  concat,
  decodeString,
  readVarint,
  walkMessage,
  writeBytesField,
  writeStringField,
  writeVarint,
  writeVarintField,
} from "./protobuf.mjs";

test("varints round-trip across byte boundaries and 64-bit values", () => {
  for (const value of [0n, 1n, 127n, 128n, 300n, 16383n, 16384n, 2n ** 32n, 2n ** 64n - 1n]) {
    const bytes = writeVarint(value);
    assert.deepEqual(readVarint(bytes, 0), { value, offset: bytes.length }, String(value));
  }
  assert.deepEqual([...writeVarint(300)], [0xac, 0x02]);
  assert.throws(() => writeVarint(-1), /negative varint/);
});

test("readVarint rejects truncated and overlong input", () => {
  assert.throws(() => readVarint(new Uint8Array(0), 0), /truncated varint/);
  assert.throws(() => readVarint(Uint8Array.of(0x80, 0x80), 0), /truncated varint/);
  assert.throws(() => readVarint(new Uint8Array(12).fill(0xff), 0), /varint too long/);
});

test("walkMessage visits varint and length-delimited fields and skips fixed-width ones", () => {
  const msg = concat([
    writeVarintField(1, 42),
    Uint8Array.of((2 << 3) | 1, 1, 2, 3, 4, 5, 6, 7, 8),
    writeStringField(3, "héllo"),
    Uint8Array.of((4 << 3) | 5, 9, 9, 9, 9),
    writeBytesField(5, new Uint8Array(0)),
  ]);
  /** @type {[number, number, string][]} */
  const seen = [];
  walkMessage(msg, (field, wire, value) => {
    seen.push([field, wire, value instanceof Uint8Array ? decodeString(value) : String(value)]);
  });
  assert.deepEqual(seen, [
    [1, 0, "42"],
    [3, 2, "héllo"],
    [5, 2, ""],
  ]);
});

test("walkMessage throws on malformed messages instead of reading past the buffer", () => {
  const cases = [
    { bytes: Uint8Array.of(0x00, 0x01), error: /invalid protobuf field/ },
    { bytes: Uint8Array.of((1 << 3) | 2, 5, 1, 2), error: /truncated length-delimited/ },
    { bytes: Uint8Array.of((1 << 3) | 1, 1, 2, 3), error: /truncated 64-bit/ },
    { bytes: Uint8Array.of((1 << 3) | 5, 1), error: /truncated 32-bit/ },
    { bytes: Uint8Array.of((1 << 3) | 3), error: /unsupported protobuf wire type 3/ },
    { bytes: Uint8Array.of((1 << 3) | 0), error: /truncated varint/ },
    // A length larger than any safe integer must not be trusted.
    { bytes: concat([Uint8Array.of((1 << 3) | 2), writeVarint(2n ** 60n)]), error: /truncated length-delimited/ },
  ];
  for (const { bytes, error } of cases) {
    assert.throws(() => walkMessage(bytes, () => {}), error, [...bytes].join(","));
  }
});

test("walkMessage hands out views that stay inside the field", () => {
  const msg = concat([writeBytesField(1, Uint8Array.of(7, 8)), writeVarintField(2, 1)]);
  walkMessage(msg, (field, _wire, value) => {
    if (field === 1) {
      assert.ok(value instanceof Uint8Array);
      assert.deepEqual([...value], [7, 8]);
    }
  });
});
