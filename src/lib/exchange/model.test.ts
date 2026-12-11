import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  appendEntry,
  applyRecipe,
  canRead,
  columnsOf,
  filterRows,
  GENESIS,
  meaningScore,
  previewHash,
  rollup,
  suggestPrice,
  type CdatToken,
  type Dataset,
  type SampleRow,
} from "./model.ts";

const rows: SampleRow[] = [
  { region: "iad", count: 12, owner: "O'Brien", title: "rock and roll" },
  { region: "lhr", count: 4, owner: "Smith", title: "jazz" },
  { region: "iad", count: 7, owner: "Lee", title: "rock" },
];

function dataset(patch: Partial<Dataset> = {}): Dataset {
  return {
    id: "ds_1",
    ownerCid: "cid_owner",
    ownerName: "Owner",
    product: "cumulus",
    title: "Storage usage",
    description: "Hourly storage usage by region",
    schema: "region,bytes",
    columns: ["region", "bytes"],
    rows: [],
    sizeEstimate: 1,
    privacyLevel: "aggregated",
    licenseTerms: "1y",
    priceUsd: 100,
    revSharePct: 85,
    status: "listed",
    createdAt: "2026-01-01T00:00:00.000Z",
    scopes: [],
    region: "iad",
    modality: "aggregate",
    topics: {},
    ...patch,
  };
}

function token(patch: Partial<CdatToken> = {}): CdatToken {
  return {
    tokenId: "t1",
    onchainId: 1,
    datasetId: "ds_1",
    saleId: "s1",
    licensee: "cid_buyer",
    ownerCid: "cid_owner",
    terms: "1y",
    amountUsd: 100,
    issuedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    burned: false,
    soulbound: true,
    transferable: false,
    ...patch,
  } as CdatToken;
}

describe("filterRows", () => {
  it("returns every row for an empty expression", () => {
    assert.equal(filterRows(rows, "   ").length, 3);
  });

  it("compares numbers numerically and strings exactly", () => {
    assert.deepEqual(filterRows(rows, "count > 5").map((r) => r.count), [12, 7]);
    assert.deepEqual(filterRows(rows, "count<=7").map((r) => r.count), [4, 7]);
    assert.deepEqual(filterRows(rows, "count != 12").map((r) => r.count), [4, 7]);
    assert.deepEqual(filterRows(rows, "region = 'iad'").map((r) => r.count), [12, 7]);
    // A string field never matches an ordering comparison.
    assert.equal(filterRows(rows, "region > 1").length, 0);
    // An unknown field never matches.
    assert.equal(filterRows(rows, "missing = 1").length, 0);
  });

  it("joins clauses with and, case-insensitively", () => {
    assert.deepEqual(filterRows(rows, "region = iad AND count < 10").map((r) => r.count), [7]);
  });

  it("keeps and inside a quoted value as part of the value", () => {
    assert.deepEqual(filterRows(rows, 'title contains "rock and roll"').map((r) => r.count), [12]);
    assert.deepEqual(filterRows(rows, "title = 'rock and roll' and count > 1").map((r) => r.count), [12]);
  });

  it("does not treat an apostrophe inside a word as a quote", () => {
    assert.deepEqual(filterRows(rows, "owner = O'Brien and count > 1").map((r) => r.count), [12]);
  });

  it("falls back to a free-text search for a clause that is not a comparison", () => {
    assert.deepEqual(filterRows(rows, "jazz").map((r) => r.count), [4]);
  });

  it("stays fast on a long run of spaces", () => {
    const started = Date.now();
    filterRows(rows, `count > 1${" ".repeat(50_000)}x`);
    assert.ok(Date.now() - started < 1000);
  });
});

describe("rollup", () => {
  it("counts and sums numeric groups", () => {
    assert.deepEqual(rollup(rows, "region"), [
      { key: "iad", count: 2, sum: null },
      { key: "lhr", count: 1, sum: null },
    ]);
    assert.deepEqual(rollup(rows, "count"), [
      { key: "12", count: 1, sum: 12 },
      { key: "4", count: 1, sum: 4 },
      { key: "7", count: 1, sum: 7 },
    ]);
  });

  it("does not count a blank string or a missing field as zero", () => {
    assert.deepEqual(rollup([{ v: "" }, { v: " " }], "v"), [
      { key: "", count: 1, sum: null },
      { key: " ", count: 1, sum: null },
    ]);
    assert.deepEqual(rollup([{ x: 1 }], "v"), [{ key: "—", count: 1, sum: null }]);
    assert.deepEqual(rollup([{ v: "3" }, { v: "3" }], "v"), [{ key: "3", count: 2, sum: 6 }]);
  });
});

describe("applyRecipe and columnsOf", () => {
  it("drops, redacts and buckets without touching the input", () => {
    const input: SampleRow[] = [{ a: 1, b: "secret", c: 44, d: "x" }];
    const out = applyRecipe(input, { drop: ["d"], redact: ["b"], bucket: ["c", "b"] });
    assert.deepEqual(out, [{ a: 1, b: "••••", c: 40 }]);
    assert.deepEqual(input[0], { a: 1, b: "secret", c: 44, d: "x" });
    assert.deepEqual(columnsOf(out), ["a", "b", "c"]);
    assert.deepEqual(columnsOf([]), []);
  });
});

describe("meaningScore", () => {
  it("is zero for an empty or one-letter query", () => {
    assert.equal(meaningScore(dataset(), ""), 0);
    assert.equal(meaningScore(dataset(), "a b"), 0);
  });

  it("scores matching words above unrelated ones and accepts plurals", () => {
    const hit = meaningScore(dataset(), "storage regions");
    const miss = meaningScore(dataset(), "volcano tectonics");
    assert.equal(hit, 1);
    assert.equal(miss, 0);
  });
});

describe("suggestPrice", () => {
  it("uses the median listed peer price and ignores revoked listings", () => {
    const datasets = [
      dataset({ priceUsd: 10 }),
      dataset({ priceUsd: 50 }),
      dataset({ priceUsd: 30 }),
      dataset({ priceUsd: 1000, status: "revoked" }),
      dataset({ priceUsd: 999, product: "veil" }),
    ];
    assert.equal(suggestPrice(datasets, "cumulus", 7), 30);
    assert.equal(suggestPrice(datasets, "hrvst", 7), 7);
  });
});

describe("canRead", () => {
  const now = Date.parse("2026-06-01T00:00:00.000Z");

  it("lets the owner and an active soulbound licensee read", () => {
    assert.equal(canRead(dataset(), [], "cid_owner", now), true);
    assert.equal(canRead(dataset(), [token()], "cid_buyer", now), true);
  });

  it("refuses expired, burned, transferable, other-dataset and other-licensee tokens", () => {
    assert.equal(canRead(dataset(), [], "cid_buyer", now), false);
    assert.equal(canRead(dataset(), [token({ expiresAt: "2026-05-01T00:00:00.000Z" })], "cid_buyer", now), false);
    assert.equal(canRead(dataset(), [token({ burned: true })], "cid_buyer", now), false);
    assert.equal(canRead(dataset(), [token({ transferable: true } as never)], "cid_buyer", now), false);
    assert.equal(canRead(dataset(), [token({ datasetId: "ds_2" })], "cid_buyer", now), false);
    assert.equal(canRead(dataset(), [token()], "cid_other", now), false);
  });
});

describe("preview ledger hashes", () => {
  it("is deterministic and sensitive to every input", () => {
    const h = previewHash("a", "b");
    assert.match(h, /^fm_[0-9a-f]{16}$/);
    assert.equal(previewHash("a", "b"), h);
    assert.notEqual(previewHash("a", "c"), h);
    assert.notEqual(previewHash("b", "b"), h);
  });

  it("chains entries from the genesis hash without mutating the ledger", () => {
    const one = appendEntry([], "list", "2026-01-01T00:00:00.000Z", "first");
    const two = appendEntry(one, "payment", "2026-01-02T00:00:00.000Z", "second");
    assert.equal(one.length, 1);
    assert.equal(one[0].prev, GENESIS);
    assert.equal(one[0].index, 1);
    assert.equal(two[1].prev, one[0].hash);
    assert.equal(two[1].index, 2);
    assert.equal(two[1].hash, previewHash(one[0].hash, `2|payment|2026-01-02T00:00:00.000Z|second`));
  });
});
