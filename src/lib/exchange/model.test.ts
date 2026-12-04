import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyRecipe,
  canRead,
  columnsOf,
  dollarsToCents,
  enclaveReceipt,
  filterRows,
  isActiveToken,
  meaningScore,
  moneyCents,
  rollup,
  splitAmount,
  splitRevenueCents,
  suggestPrice,
  termExpiry,
  type CdatToken,
  type Dataset,
  type SampleRow,
} from "./model.ts";
import { seedDatasets } from "./seed.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-03T00:00:00.000Z");

function sampleDataset(overrides: Partial<Dataset> = {}): Dataset {
  const base = seedDatasets()[0];
  assert.ok(base, "seed has at least one dataset");
  return { ...base, ...overrides };
}

function token(overrides: Partial<CdatToken> = {}): CdatToken {
  return {
    tokenId: "cdat_1",
    onchainId: 1,
    datasetId: "ds_1",
    saleId: "sale_1",
    licensee: "cid_harbor",
    ownerCid: "cid_alex",
    terms: "30d",
    amountUsd: 10,
    issuedAt: new Date(NOW - DAY).toISOString(),
    // canRead reads the real clock, so the default token must stay live relative to it.
    expiresAt: new Date(Date.now() + DAY).toISOString(),
    burned: false,
    soulbound: true,
    transferable: false,
    ...overrides,
  };
}

describe("termExpiry", () => {
  const from = "2026-01-01T00:00:00.000Z";

  it("counts days and years from the start instant", () => {
    assert.equal(termExpiry("CDAT-research-30d", from), "2026-01-31T00:00:00.000Z");
    assert.equal(termExpiry("7d", from), "2026-01-08T00:00:00.000Z");
    assert.equal(termExpiry("CDAT-commercial-1y", from), "2027-01-01T00:00:00.000Z");
    assert.equal(termExpiry("2y", from), new Date(Date.parse(from) + 2 * 365 * DAY).toISOString());
  });

  it("reads the long unit words as well as the short form", () => {
    assert.equal(termExpiry("30 days", from), "2026-01-31T00:00:00.000Z");
    assert.equal(termExpiry("1 day", from), "2026-01-02T00:00:00.000Z");
    assert.equal(termExpiry("1 year", from), "2027-01-01T00:00:00.000Z");
    assert.equal(termExpiry("2 years", from), new Date(Date.parse(from) + 2 * 365 * DAY).toISOString());
  });

  it("does not read a duration out of an unrelated word", () => {
    assert.equal(termExpiry("10 dogs may visit", from), new Date(Date.parse(from) + 365 * DAY).toISOString());
  });

  it("falls back to one year when the terms name no duration", () => {
    assert.equal(termExpiry("perpetual research use", from), new Date(Date.parse(from) + 365 * DAY).toISOString());
  });
});

describe("isActiveToken", () => {
  it("is active only before expiry and when not burned", () => {
    assert.equal(isActiveToken(token(), NOW), true);
    assert.equal(isActiveToken(token({ expiresAt: new Date(NOW - 1).toISOString() }), NOW), false);
    assert.equal(isActiveToken(token({ burned: true }), NOW), false);
  });
});

describe("canRead", () => {
  const dataset = sampleDataset({ id: "ds_1", ownerCid: "cid_alex" });

  it("lets the owner read their own dataset with no tokens", () => {
    assert.equal(canRead(dataset, [], "cid_alex"), true);
  });

  it("lets a licensee read through an active soulbound, non-transferable token only", () => {
    assert.equal(canRead(dataset, [token({ datasetId: "ds_1" })], "cid_harbor"), true);
    assert.equal(canRead(dataset, [token({ datasetId: "ds_1", burned: true })], "cid_harbor"), false);
    assert.equal(
      canRead(dataset, [token({ datasetId: "ds_1", expiresAt: new Date(NOW - DAY).toISOString() })], "cid_harbor"),
      false,
    );
    assert.equal(canRead(dataset, [token({ datasetId: "ds_other" })], "cid_harbor"), false);
    assert.equal(canRead(dataset, [token({ datasetId: "ds_1" })], "cid_stranger"), false);
  });
});

describe("splitAmount and splitRevenueCents edges", () => {
  it("gives the whole amount to the owner at 100 percent and to the platform at 0 percent", () => {
    assert.deepEqual(splitRevenueCents(1234, 100), { amountCents: 1234, ownerCents: 1234, platformCents: 0 });
    assert.deepEqual(splitRevenueCents(1234, 0), { amountCents: 1234, ownerCents: 0, platformCents: 1234 });
  });

  it("keeps the two shares summing to the amount for dollar inputs", () => {
    const parts = splitAmount(19.99, 85);
    assert.equal(parts.amountCents, 1999);
    assert.equal(parts.ownerCents + parts.platformCents, 1999);
    assert.equal(parts.userShareUsd + parts.platformShareUsd, 19.99);
  });

  it("refuses negative amounts and out-of-range percentages", () => {
    assert.throws(() => splitRevenueCents(-1, 85), /non-negative/);
    assert.throws(() => splitRevenueCents(100, 101), /0 to 100/);
    assert.throws(() => splitRevenueCents(100, 85.5), /0 to 100/);
  });
});

describe("dollarsToCents and moneyCents boundaries", () => {
  it("converts whole and fractional dollars without float drift", () => {
    assert.equal(dollarsToCents(0), 0);
    assert.equal(dollarsToCents(0.1 + 0.2), 30);
    assert.equal(dollarsToCents(1234.5), 123450);
  });

  it("refuses negative, non-finite and exponent-form amounts instead of guessing", () => {
    assert.throws(() => dollarsToCents(-0.01), /non-negative/);
    assert.throws(() => dollarsToCents(Number.NaN), /non-negative/);
    assert.throws(() => dollarsToCents(Number.POSITIVE_INFINITY), /non-negative/);
    assert.throws(() => dollarsToCents(1e21), /could not be converted/);
  });

  it("formats integer cents with a thousands separator and two decimals", () => {
    assert.equal(moneyCents(0), "$0.00");
    assert.equal(moneyCents(5), "$0.05");
    assert.equal(moneyCents(123456), "$1,234.56");
    assert.equal(moneyCents(-150), "-$1.50");
  });
});

describe("filterRows", () => {
  const rows: SampleRow[] = [
    { id: "a", region: "iad", score: 4, note: "Cloud front" },
    { id: "b", region: "lhr", score: 9, note: "fog bank" },
    { id: "c", region: "iad", score: 12, note: "clear sky" },
  ];

  it("returns every row for an empty expression", () => {
    assert.equal(filterRows(rows, "   ").length, 3);
  });

  it("matches equality on strings and numbers", () => {
    assert.deepEqual(
      filterRows(rows, "region = iad").map((r) => r.id),
      ["a", "c"],
    );
    assert.deepEqual(
      filterRows(rows, "score = 9").map((r) => r.id),
      ["b"],
    );
  });

  it("compares numbers with < > <= >= and combines clauses with and", () => {
    assert.deepEqual(
      filterRows(rows, "score >= 9").map((r) => r.id),
      ["b", "c"],
    );
    assert.deepEqual(
      filterRows(rows, "score < 10 AND region = iad").map((r) => r.id),
      ["a"],
    );
  });

  it("orders numeric strings by their number, as rollup does", () => {
    const mixed: SampleRow[] = [
      { id: "s", region: "ord", score: "7", note: "csv row" },
      { id: "t", region: "ord", score: " 3 ", note: "csv row" },
      { id: "u", region: "ord", score: "", note: "blank" },
      { id: "v", region: "ord", score: "n/a", note: "text" },
    ];
    assert.deepEqual(
      filterRows(mixed, "score > 5").map((r) => r.id),
      ["s"],
    );
    assert.deepEqual(
      filterRows(mixed, "score <= 3").map((r) => r.id),
      ["t"],
    );
  });

  it("treats contains as a case-insensitive substring match", () => {
    assert.deepEqual(
      filterRows(rows, "note contains CLOUD").map((r) => r.id),
      ["a"],
    );
  });

  it("does an any-field text search for a bare word", () => {
    assert.deepEqual(
      filterRows(rows, "fog").map((r) => r.id),
      ["b"],
    );
  });

  it("refuses a numeric comparison on a non-numeric value and an unknown field", () => {
    assert.deepEqual(filterRows(rows, "region > 3"), []);
    assert.deepEqual(filterRows(rows, "missing = x"), []);
  });
});

describe("rollup and applyRecipe", () => {
  it("groups by the field's own value, counting rows and summing that numeric value", () => {
    const groups = rollup([{ score: 4 }, { score: 4 }, { score: 6 }], "score");
    assert.deepEqual(groups.find((g) => g.key === "4"), { key: "4", count: 2, sum: 8 });
    assert.deepEqual(groups.find((g) => g.key === "6"), { key: "6", count: 1, sum: 6 });
  });

  it("returns a null sum for a text field and groups missing values under an em dash", () => {
    const groups = rollup([{ region: "iad" }, { region: "iad" }, { region: "lhr" }], "region");
    assert.deepEqual(groups.find((g) => g.key === "iad"), { key: "iad", count: 2, sum: null });
    assert.deepEqual(rollup([{ x: 1 }], "missing"), [{ key: "—", count: 1, sum: null }]);
  });

  it("drops, redacts and buckets fields without touching the source rows", () => {
    const source: SampleRow[] = [{ id: "u1", email: "a@b.c", cloudCover: 47, region: "fra" }];
    const out = applyRecipe(source, { drop: ["id"], redact: ["email"], bucket: ["cloudCover"] });
    assert.deepEqual(out, [{ email: "••••", cloudCover: 50, region: "fra" }]);
    assert.equal(source[0].email, "a@b.c");
    assert.equal(source[0].cloudCover, 47);
  });

  it("lists columns from the first row only", () => {
    assert.deepEqual(columnsOf([{ a: 1, b: 2 }, { a: 3 }]), ["a", "b"]);
    assert.deepEqual(columnsOf([]), []);
  });
});

describe("suggestPrice and meaningScore", () => {
  const seeded = seedDatasets();
  const product = seeded[0].product;

  it("falls back when no live peer lists the product", () => {
    assert.equal(suggestPrice([], product, 42), 42);
  });

  it("ignores revoked peers when suggesting a price", () => {
    const peers = [
      sampleDataset({ product, priceUsd: 10, status: "listed" }),
      sampleDataset({ product, priceUsd: 999, status: "revoked" }),
    ];
    assert.equal(suggestPrice(peers, product, 1), 10);
  });

  it("scores a dataset higher for a query that matches its own text", () => {
    const dataset = sampleDataset({ title: "Harbor AIS traffic", description: "vessel positions", modality: "ais" });
    assert.ok(meaningScore(dataset, "harbor ais") > meaningScore(dataset, "forecast weather"));
    assert.equal(meaningScore(dataset, "a"), 0, "single-letter tokens are ignored");
  });
});

describe("enclaveReceipt", () => {
  it("is deterministic for the same dataset, expression and count, and changes with any of them", () => {
    const a = enclaveReceipt("ds_1", "region = iad", 3);
    assert.equal(a, enclaveReceipt("ds_1", "region = iad", 3));
    assert.notEqual(a, enclaveReceipt("ds_1", "region = iad", 4));
    assert.notEqual(a, enclaveReceipt("ds_2", "region = iad", 3));
    assert.match(a, /^fm_[0-9a-f]{16}$/);
  });
});
