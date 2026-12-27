import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parsePersisted } from "./persisted.ts";

const good = {
  datasets: [],
  consents: [],
  licenses: [],
  sales: [],
  tokens: [],
  payouts: [],
  ledger: [],
  audit: [],
  wallets: { cid_a: 1200 },
  platformCents: 300,
  nextOnchainId: 7,
};

describe("saved Exchange books", () => {
  it("accepts a snapshot this build wrote", () => {
    assert.deepEqual(parsePersisted(JSON.stringify({ ...good, walletUsd: 12, platformUsd: 3 })), good);
  });

  it("keeps records inside the lists", () => {
    const books = { ...good, datasets: [{ id: "d1" }], audit: [{ id: "a1" }] };
    assert.deepEqual(parsePersisted(JSON.stringify(books)), books);
  });

  it("refuses snapshots the views would crash on", () => {
    for (const raw of [
      "not json",
      "null",
      "[]",
      "42",
      JSON.stringify({ ...good, tokens: undefined }),
      JSON.stringify({ ...good, sales: {} }),
      JSON.stringify({ ...good, wallets: null }),
      JSON.stringify({ ...good, wallets: { cid_a: "12" } }),
      JSON.stringify({ ...good, platformCents: "300" }),
      JSON.stringify({ ...good, nextOnchainId: 1.5 }),
      JSON.stringify({ ...good, nextOnchainId: 0 }),
      JSON.stringify({ ...good, nextOnchainId: -3 }),
      JSON.stringify({ ...good, nextOnchainId: 1e300 }),
      JSON.stringify({ ...good, datasets: [null] }),
      JSON.stringify({ ...good, ledger: [{ id: "l1" }, 3] }),
      JSON.stringify({ ...good, audit: [["nested"]] }),
    ]) {
      assert.equal(parsePersisted(raw), null, raw);
    }
  });
});
