import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { settlePayout } from "./lifecycle.ts";
import { parsePersisted } from "./persisted.ts";
import { seedBooks } from "./seed.ts";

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

  it("keeps the records the Exchange itself writes", () => {
    let books = seedBooks();
    const payout = books.payouts[0];
    assert.ok(payout, "seed has a sale to settle");
    books = settlePayout(books, { actorCid: payout.cid, saleId: payout.saleId, at: "2026-11-08T00:00:00.000Z" });
    for (const key of ["datasets", "consents", "licenses", "sales", "tokens", "payouts", "ledger", "audit"] as const) {
      assert.ok(books[key].length > 0, `${key} is exercised`);
    }
    assert.deepEqual(parsePersisted(JSON.stringify(books)), books);
  });

  it("refuses records missing a field the views read without a guard", () => {
    const books = seedBooks();
    const [dataset, ...rest] = books.datasets;
    const { columns: _columns, ...noColumns } = dataset;
    assert.equal(parsePersisted(JSON.stringify({ ...books, datasets: [noColumns, ...rest] })), null);
    const [consent] = books.consents;
    assert.equal(parsePersisted(JSON.stringify({ ...books, consents: [{ ...consent, decisions: null }] })), null);
    assert.equal(parsePersisted(JSON.stringify({ ...books, datasets: [{ ...dataset, topics: [] }] })), null);
    assert.equal(parsePersisted(JSON.stringify({ ...books, licenses: [{ ...books.licenses[0], amountCents: "1" }] })), null);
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
      JSON.stringify({ ...good, datasets: [null] }),
      JSON.stringify({ ...good, ledger: [{ id: "l1" }, 3] }),
      JSON.stringify({ ...good, audit: [["nested"]] }),
    ]) {
      assert.equal(parsePersisted(raw), null, raw);
    }
  });
});
