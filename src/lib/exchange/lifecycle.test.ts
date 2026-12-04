import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  acceptLicense,
  auditVisibleTo,
  emptyBooks,
  LifecycleError,
  offerLicense,
  publishDataset,
  readRows,
  recordExistingListing,
  recordRejectedTransfer,
  revokeLicense,
  setScope,
  settlePayout,
  SoulboundError,
  TenantIsolationError,
  transferCdat,
} from "./lifecycle.ts";
import {
  divTrunc,
  dollarsToCents,
  FIRMAMENT_CHANNEL,
  REV_SHARE,
  SESSION_CID,
  splitHolds,
  splitRevenueCents,
  type Dataset,
} from "./model.ts";
import { seedBooks } from "./seed.ts";
import { decodeSse, drift, encodeSse, positionOf } from "./stream.ts";
import { driveHeaders, driveObjectUrl, previewShareHref } from "./drive-client.ts";

function sample(owner = "cid_alex"): Dataset {
  return {
    id: "ds_unit",
    ownerCid: owner,
    ownerName: "Alex Rivera",
    product: "cumulus",
    title: "Unit aggregates",
    description: "Synthetic rows for the lifecycle tests.",
    schema: "category,count",
    columns: ["category", "count"],
    rows: [
      { category: "photos", count: 2 },
      { category: "archive", count: 5 },
    ],
    sizeEstimate: 10,
    privacyLevel: "aggregated",
    licenseTerms: "CDAT-research-1y",
    priceUsd: 1,
    revSharePct: REV_SHARE,
    status: "listed",
    createdAt: "2026-11-01T00:00:00.000Z",
    rowScopes: ["usage_metrics", "workflow_stats"],
    scopes: ["usage_metrics", "workflow_stats"],
    region: "iad",
    modality: "aggregate",
    topics: { storage: 1 },
  };
}

describe("revenue split", () => {
  it("uses integer truncating division and keeps an 85/15 remainder", () => {
    assert.equal(divTrunc(8585, 100), 85);
    const exact = splitRevenueCents(10_000);
    assert.deepEqual(exact, { amountCents: 10_000, ownerCents: 8_500, platformCents: 1_500 });
    const dust = splitRevenueCents(101);
    assert.equal(dust.ownerCents, 85);
    assert.equal(dust.platformCents, 16);
    assert.equal(dust.ownerCents + dust.platformCents, 101);
    const penny = splitRevenueCents(1);
    assert.equal(penny.ownerCents + penny.platformCents, 1);
    assert.equal(dollarsToCents(80.5), 8050);
    assert.throws(() => splitRevenueCents(1.5), /safe integer/);
    assert.throws(() => splitRevenueCents(-1), /safe integer/);
  });

  it("matches the seeded sale", () => {
    const books = seedBooks();
    const sale = books.sales[0];
    assert.ok(sale);
    assert.equal(sale.amountCents, 40_000);
    assert.equal(sale.ownerCents, 34_000);
    assert.equal(sale.platformCents, 6_000);
    assert.equal(splitHolds(sale, REV_SHARE), true);
    assert.equal(books.platformCents, 6_000);
    assert.equal(FIRMAMENT_CHANNEL, "preview");
  });
});

describe("consent", () => {
  it("opts in per scope and revokes one scope without dropping the other", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    const before = books.audit.filter((event) => event.action === "scope_grant");
    assert.equal(before.length, 2);
    books = setScope(books, {
      actorCid: "cid_alex",
      datasetId: "ds_unit",
      scope: "workflow_stats",
      grant: false,
      at: "2026-11-02T00:00:00.000Z",
    });
    const consent = books.consents[0];
    assert.ok(consent);
    assert.equal(consent.granted, true);
    assert.deepEqual(consent.scopes, ["usage_metrics"]);
    assert.equal(
      books.audit.some((event) => event.action === "scope_revoke" && event.scope === "workflow_stats"),
      true,
    );
    const again = setScope(books, {
      actorCid: "cid_alex",
      datasetId: "ds_unit",
      scope: "workflow_stats",
      grant: false,
      at: "2026-11-02T00:00:01.000Z",
    });
    assert.equal(again.audit.length, books.audit.length);
  });

  it("revoking the last scope burns an accepted CDAT and records the trail", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, {
      actorCid: "cid_harbor",
      datasetId: "ds_unit",
      at: "2026-11-03T00:00:00.000Z",
    });
    const offer = books.licenses[0];
    assert.ok(offer);
    books = acceptLicense(books, {
      actorCid: "cid_alex",
      licenseId: offer.id,
      at: "2026-11-03T01:00:00.000Z",
    });
    books = setScope(books, {
      actorCid: "cid_alex",
      datasetId: "ds_unit",
      scope: "usage_metrics",
      grant: false,
      at: "2026-11-03T02:00:00.000Z",
    });
    books = setScope(books, {
      actorCid: "cid_alex",
      datasetId: "ds_unit",
      scope: "workflow_stats",
      grant: false,
      at: "2026-11-03T03:00:00.000Z",
    });
    assert.equal(books.datasets[0]?.status, "revoked");
    assert.equal(books.tokens[0]?.burned, true);
    assert.equal(books.licenses.every((license) => license.phase === "revoked"), true);
    assert.equal(books.sales[0]?.status, "refunded");
    assert.equal(books.wallets.cid_harbor, 500_000);
  });

  it("revoking a scope narrows an open offer so it can still be accepted", () => {
    let books = recordExistingListing(emptyBooks(), sample("cid_kepler"));
    books = offerLicense(books, {
      actorCid: "cid_harbor",
      datasetId: "ds_unit",
      at: "2026-11-03T00:00:00.000Z",
    });
    books = setScope(books, {
      actorCid: "cid_kepler",
      datasetId: "ds_unit",
      scope: "workflow_stats",
      grant: false,
      at: "2026-11-03T01:00:00.000Z",
    });
    const offer = books.licenses[0];
    assert.ok(offer);
    assert.equal(offer.phase, "offered");
    assert.deepEqual(offer.scopes, ["usage_metrics"]);
    books = acceptLicense(books, {
      actorCid: "cid_kepler",
      licenseId: offer.id,
      at: "2026-11-03T02:00:00.000Z",
    });
    assert.equal(books.licenses[0]?.phase, "accepted");
    assert.deepEqual(books.licenses[0]?.scopes, ["usage_metrics"]);
  });

  it("revoking the last scope an open offer names closes that offer", () => {
    let books = recordExistingListing(emptyBooks(), sample("cid_kepler"));
    books = setScope(books, {
      actorCid: "cid_kepler",
      datasetId: "ds_unit",
      scope: "usage_metrics",
      grant: false,
      at: "2026-11-03T00:00:00.000Z",
    });
    books = offerLicense(books, {
      actorCid: "cid_harbor",
      datasetId: "ds_unit",
      at: "2026-11-03T01:00:00.000Z",
    });
    const offer = books.licenses[0];
    assert.deepEqual(offer?.scopes, ["workflow_stats"]);
    books = setScope(books, {
      actorCid: "cid_kepler",
      datasetId: "ds_unit",
      scope: "usage_metrics",
      grant: true,
      at: "2026-11-03T02:00:00.000Z",
    });
    books = setScope(books, {
      actorCid: "cid_kepler",
      datasetId: "ds_unit",
      scope: "workflow_stats",
      grant: false,
      at: "2026-11-03T03:00:00.000Z",
    });
    assert.equal(books.licenses[0]?.phase, "revoked");
    assert.equal(books.datasets[0]?.status, "listed");
    assert.equal(books.wallets.cid_harbor, 500_000);
  });
});

describe("partial withdrawal read gate", () => {
  it("a full license reads every row, including untagged rows", () => {
    const untagged = { ...sample(), id: "ds_untagged" };
    delete (untagged as Partial<Dataset>).rowScopes;
    let books = recordExistingListing(emptyBooks(), untagged);
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_untagged", at: "2026-11-05T00:00:00.000Z" });
    const offer = books.licenses[0];
    books = acceptLicense(books, { actorCid: "cid_alex", licenseId: offer?.id ?? "", at: "2026-11-05T01:00:00.000Z" });
    assert.equal(readRows(books, "cid_harbor", "ds_untagged").length, 2);
  });

  it("one withdrawn scope leaves the licensee only the rows tagged with the scope still held", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at: "2026-11-05T00:00:00.000Z" });
    const offer = books.licenses[0];
    assert.ok(offer);
    books = acceptLicense(books, { actorCid: "cid_alex", licenseId: offer.id, at: "2026-11-05T01:00:00.000Z" });
    assert.equal(readRows(books, "cid_harbor", "ds_unit").length, 2);
    books = setScope(books, {
      actorCid: "cid_alex",
      datasetId: "ds_unit",
      scope: "workflow_stats",
      grant: false,
      at: "2026-11-05T02:00:00.000Z",
    });
    assert.equal(books.licenses[0]?.phase, "accepted");
    assert.equal(books.tokens[0]?.burned, false);
    assert.deepEqual(readRows(books, "cid_harbor", "ds_unit"), [{ category: "photos", count: 2 }]);
    assert.equal(readRows(books, "cid_alex", "ds_unit").length, 2);
  });

  it("untagged rows are not readable through a narrowed license", () => {
    const untagged = { ...sample(), id: "ds_untagged" };
    delete (untagged as Partial<Dataset>).rowScopes;
    let books = recordExistingListing(emptyBooks(), untagged);
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_untagged", at: "2026-11-05T00:00:00.000Z" });
    const offer = books.licenses[0];
    books = acceptLicense(books, { actorCid: "cid_alex", licenseId: offer?.id ?? "", at: "2026-11-05T01:00:00.000Z" });
    books = setScope(books, {
      actorCid: "cid_alex",
      datasetId: "ds_untagged",
      scope: "workflow_stats",
      grant: false,
      at: "2026-11-05T02:00:00.000Z",
    });
    assert.deepEqual(readRows(books, "cid_harbor", "ds_untagged"), []);
  });

  it("all scopes withdrawn: the licensee reads nothing", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at: "2026-11-05T00:00:00.000Z" });
    const offer = books.licenses[0];
    books = acceptLicense(books, { actorCid: "cid_alex", licenseId: offer?.id ?? "", at: "2026-11-05T01:00:00.000Z" });
    books = setScope(books, { actorCid: "cid_alex", datasetId: "ds_unit", scope: "workflow_stats", grant: false, at: "2026-11-05T02:00:00.000Z" });
    books = setScope(books, { actorCid: "cid_alex", datasetId: "ds_unit", scope: "usage_metrics", grant: false, at: "2026-11-05T03:00:00.000Z" });
    assert.throws(() => readRows(books, "cid_harbor", "ds_unit"), TenantIsolationError);
  });

  it("regranting the withdrawn scope does not restore a narrowed CDAT's reads", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at: "2026-11-05T00:00:00.000Z" });
    const offer = books.licenses[0];
    assert.ok(offer);
    books = acceptLicense(books, { actorCid: "cid_alex", licenseId: offer.id, at: "2026-11-05T01:00:00.000Z" });
    books = setScope(books, {
      actorCid: "cid_alex",
      datasetId: "ds_unit",
      scope: "workflow_stats",
      grant: false,
      at: "2026-11-05T02:00:00.000Z",
    });
    books = setScope(books, {
      actorCid: "cid_alex",
      datasetId: "ds_unit",
      scope: "workflow_stats",
      grant: true,
      at: "2026-11-05T03:00:00.000Z",
    });
    assert.deepEqual(books.licenses[0]?.scopes, ["usage_metrics"]);
    assert.deepEqual(readRows(books, "cid_harbor", "ds_unit"), [{ category: "photos", count: 2 }]);
  });

  it("an offer narrowed by a withdrawal can be accepted, and its licensee reads only the scope it kept", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at: "2026-11-05T00:00:00.000Z" });
    books = setScope(books, {
      actorCid: "cid_alex",
      datasetId: "ds_unit",
      scope: "workflow_stats",
      grant: false,
      at: "2026-11-05T01:00:00.000Z",
    });
    const offer = books.licenses[0];
    assert.ok(offer);
    books = acceptLicense(books, { actorCid: "cid_alex", licenseId: offer.id, at: "2026-11-05T02:00:00.000Z" });
    assert.equal(books.licenses[0]?.phase, "accepted");
    assert.deepEqual(readRows(books, "cid_harbor", "ds_unit"), [{ category: "photos", count: 2 }]);
  });

  it("regranting a withdrawn scope does not widen a narrowed offer before it is accepted", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at: "2026-11-05T00:00:00.000Z" });
    books = setScope(books, {
      actorCid: "cid_alex",
      datasetId: "ds_unit",
      scope: "workflow_stats",
      grant: false,
      at: "2026-11-05T01:00:00.000Z",
    });
    books = setScope(books, {
      actorCid: "cid_alex",
      datasetId: "ds_unit",
      scope: "workflow_stats",
      grant: true,
      at: "2026-11-05T02:00:00.000Z",
    });
    const offer = books.licenses[0];
    assert.deepEqual(offer?.scopes, ["usage_metrics"]);
    assert.equal(offer?.narrowed, true);
    books = acceptLicense(books, { actorCid: "cid_alex", licenseId: offer?.id ?? "", at: "2026-11-05T03:00:00.000Z" });
    assert.deepEqual(books.licenses[0]?.scopes, ["usage_metrics"]);
    assert.deepEqual(readRows(books, "cid_harbor", "ds_unit"), [{ category: "photos", count: 2 }]);
  });

  it("publish rejects row tags that are not opted-in scopes or do not line up with the rows", () => {
    const base = {
      actorCid: "cid_alex",
      product: "cumulus" as const,
      title: "t",
      description: "d",
      rows: [{ category: "photos", count: 2 }],
      scopes: ["usage_metrics"],
      licenseTerms: "CDAT-research-1y",
      priceUsd: 1,
      region: "iad" as const,
      modality: "aggregate" as const,
      topics: {},
      recipe: { drop: [], redact: [], bucket: [] },
      at: "2026-11-06T00:00:00.000Z",
    };
    assert.throws(() => publishDataset(emptyBooks(), { ...base, rowScopes: ["workflow_stats"] }), LifecycleError);
    assert.throws(() => publishDataset(emptyBooks(), { ...base, rowScopes: [] }), LifecycleError);
    const ok = publishDataset(emptyBooks(), { ...base, rowScopes: ["usage_metrics"] });
    assert.deepEqual(ok.datasets[0]?.rowScopes, ["usage_metrics"]);
  });
});

describe("tenant isolation", () => {
  it("hides rows, consent changes, payouts, and audit from other tenants", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    assert.throws(() => readRows(books, "cid_harbor", "ds_unit"), TenantIsolationError);
    assert.deepEqual(readRows(books, "cid_alex", "ds_unit"), books.datasets[0]?.rows);
    assert.throws(
      () =>
        setScope(books, {
          actorCid: "cid_harbor",
          datasetId: "ds_unit",
          scope: "usage_metrics",
          grant: false,
          at: "2026-11-04T00:00:00.000Z",
        }),
      TenantIsolationError,
    );
    books = offerLicense(books, {
      actorCid: "cid_harbor",
      datasetId: "ds_unit",
      at: "2026-11-04T01:00:00.000Z",
    });
    const offer = books.licenses[0];
    assert.ok(offer);
    books = acceptLicense(books, {
      actorCid: "cid_alex",
      licenseId: offer.id,
      at: "2026-11-04T02:00:00.000Z",
    });
    assert.equal(readRows(books, "cid_harbor", "ds_unit").length, 2);
    assert.throws(() => readRows(books, "cid_kepler", "ds_unit"), TenantIsolationError);
    const saleId = books.sales[0]?.id ?? "";
    assert.throws(
      () => settlePayout(books, { actorCid: "cid_harbor", saleId, at: "2026-11-04T03:00:00.000Z" }),
      TenantIsolationError,
    );
    books = settlePayout(books, {
      actorCid: "cid_alex",
      saleId,
      at: "2026-11-04T03:00:00.000Z",
    });
    assert.equal(books.wallets.cid_alex, 240_000 + 85);
    const harbor = auditVisibleTo(books.audit, "cid_harbor").map((event) => event.action);
    assert.equal(harbor.includes("scope_grant"), false);
    assert.equal(harbor.includes("offer"), true);
    const kepler = auditVisibleTo(books.audit, "cid_kepler");
    assert.equal(kepler.length, 0);
  });
});

describe("license lifecycle", () => {
  it("offers, accepts, and revokes with a soulbound CDAT", () => {
    let books = recordExistingListing(emptyBooks(), sample("cid_kepler"));
    books = offerLicense(books, {
      actorCid: "cid_alex",
      datasetId: "ds_unit",
      at: "2026-11-05T00:00:00.000Z",
    });
    const offer = books.licenses[0];
    assert.ok(offer);
    assert.equal(offer.phase, "offered");
    assert.equal(offer.ownerCents, 85);
    assert.equal(offer.platformCents, 15);
    assert.equal(books.wallets.cid_alex, 240_000);
    assert.throws(
      () =>
        acceptLicense(books, {
          actorCid: "cid_alex",
          licenseId: offer.id,
          at: "2026-11-05T01:00:00.000Z",
        }),
      TenantIsolationError,
    );
    books = acceptLicense(books, {
      actorCid: "cid_kepler",
      licenseId: offer.id,
      at: "2026-11-05T01:00:00.000Z",
    });
    const token = books.tokens[0];
    assert.ok(token);
    assert.equal(token.soulbound, true);
    assert.equal(token.transferable, false);
    assert.equal(books.datasets[0]?.status, "sold");
    assert.equal(books.wallets.cid_alex, 240_000 - 100);
    assert.equal(books.platformCents, 15);
    assert.throws(() => transferCdat(token, "cid_north"), SoulboundError);
    const rejected = recordRejectedTransfer(books, {
      actorCid: "cid_alex",
      tokenId: token.tokenId,
      toCid: "cid_north",
      at: "2026-11-05T02:00:00.000Z",
    });
    assert.equal(rejected.tokens[0]?.licensee, "cid_alex");
    assert.equal(rejected.audit.at(-1)?.action, "transfer_rejected");
    books = revokeLicense(books, {
      actorCid: "cid_kepler",
      licenseId: offer.id,
      at: "2026-11-05T03:00:00.000Z",
    });
    assert.equal(books.licenses[0]?.phase, "revoked");
    assert.equal(books.tokens[0]?.burned, true);
    assert.equal(books.datasets[0]?.status, "listed");
    assert.equal(books.wallets.cid_alex, 240_000);
    assert.equal(books.platformCents, 0);
    assert.throws(
      () =>
        revokeLicense(books, {
          actorCid: "cid_north",
          licenseId: offer.id,
          at: "2026-11-05T04:00:00.000Z",
        }),
      TenantIsolationError,
    );
  });

  it("keeps a settled preview payout when the license is later revoked", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, {
      actorCid: "cid_north",
      datasetId: "ds_unit",
      at: "2026-11-06T00:00:00.000Z",
    });
    const offer = books.licenses[0];
    assert.ok(offer);
    books = acceptLicense(books, {
      actorCid: SESSION_CID,
      licenseId: offer.id,
      at: "2026-11-06T01:00:00.000Z",
    });
    const saleId = books.sales[0]?.id ?? "";
    books = settlePayout(books, {
      actorCid: SESSION_CID,
      saleId,
      at: "2026-11-06T02:00:00.000Z",
    });
    const settled = books.wallets.cid_alex;
    books = revokeLicense(books, {
      actorCid: SESSION_CID,
      licenseId: offer.id,
      at: "2026-11-06T03:00:00.000Z",
    });
    assert.equal(books.tokens[0]?.burned, true);
    assert.equal(books.wallets.cid_alex, settled);
    assert.equal(books.payouts[0]?.paid, true);
    assert.equal(books.sales[0]?.status, "completed");
  });
});

describe("licensing guards", () => {
  const at = "2026-11-04T00:00:00.000Z";

  it("only the owner can accept an offer or change consent", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at });
    const offer = books.licenses[0];
    assert.ok(offer);
    assert.throws(
      () => acceptLicense(books, { actorCid: "cid_harbor", licenseId: offer.id, at }),
      TenantIsolationError,
    );
    assert.throws(
      () =>
        setScope(books, {
          actorCid: "cid_harbor",
          datasetId: "ds_unit",
          scope: "usage_metrics",
          grant: false,
          at,
        }),
      TenantIsolationError,
    );
  });

  it("a third party cannot revoke someone else's license", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at });
    const offer = books.licenses[0];
    assert.ok(offer);
    assert.throws(
      () => revokeLicense(books, { actorCid: "cid_kepler", licenseId: offer.id, at }),
      TenantIsolationError,
    );
  });

  it("refuses to accept when the licensee's preview balance is short", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at });
    const offer = books.licenses[0];
    assert.ok(offer);
    books = { ...books, wallets: { ...books.wallets, cid_harbor: 0 } };
    assert.throws(
      () => acceptLicense(books, { actorCid: "cid_alex", licenseId: offer.id, at }),
      /balance is short/,
    );
  });

  it("a sold dataset takes no second offer until the owner re-opts in", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at });
    const offer = books.licenses[0];
    assert.ok(offer);
    books = acceptLicense(books, { actorCid: "cid_alex", licenseId: offer.id, at });
    assert.equal(books.datasets[0]?.status, "sold");
    assert.throws(
      () => offerLicense(books, { actorCid: "cid_kepler", datasetId: "ds_unit", at }),
      /Only a listed dataset/,
    );
  });

  it("a fully withdrawn dataset is unlisted, then relisted when a scope is granted again", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    for (const scope of ["usage_metrics", "workflow_stats"]) {
      books = setScope(books, { actorCid: "cid_alex", datasetId: "ds_unit", scope, grant: false, at });
    }
    assert.equal(books.datasets[0]?.status, "revoked");
    assert.throws(
      () => offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at }),
      /Only a listed dataset/,
    );
    books = setScope(books, { actorCid: "cid_alex", datasetId: "ds_unit", scope: "usage_metrics", grant: true, at });
    assert.equal(books.datasets[0]?.status, "listed");
    assert.deepEqual(books.datasets[0]?.scopes, ["usage_metrics"]);
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at });
    assert.deepEqual(books.licenses[0]?.scopes, ["usage_metrics"]);
  });
});

describe("offer guards", () => {
  const at = "2026-11-04T00:00:00.000Z";

  it("the owner cannot offer on their own dataset, and nothing is recorded", () => {
    const books = recordExistingListing(emptyBooks(), sample());
    assert.throws(
      () => offerLicense(books, { actorCid: "cid_alex", datasetId: "ds_unit", at }),
      /does not offer to license their own dataset/,
    );
    assert.equal(books.licenses.length, 0);
  });

  it("one licensee holds one open offer at a time, and a second offer records nothing", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at });
    const auditBefore = books.audit.filter((event) => event.action === "offer").length;
    assert.throws(
      () => offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at }),
      /An open offer already exists/,
    );
    assert.equal(books.licenses.length, 1);
    assert.equal(books.audit.filter((event) => event.action === "offer").length, auditBefore);
    books = offerLicense(books, { actorCid: "cid_kepler", datasetId: "ds_unit", at });
    assert.equal(books.licenses.length, 2);
  });

  it("refuses a zero, negative or fractional offer amount, and records nothing", () => {
    const books = recordExistingListing(emptyBooks(), sample());
    for (const amountCents of [0, -5, 1.5]) {
      assert.throws(
        () => offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at, amountCents }),
        /positive integer number of cents/,
      );
    }
    assert.equal(books.licenses.length, 0);
    assert.equal(books.audit.filter((event) => event.action === "offer").length, 0);
  });
});

describe("owner share guards", () => {
  const at = "2026-11-05T00:00:00.000Z";

  it("splits an 80.50 offer as 68.42 to the owner and 12.08 to the platform, in integer cents", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at, amountCents: 8050 });
    const offer = books.licenses[0];
    assert.ok(offer);
    assert.equal(offer.ownerCents, 6842);
    assert.equal(offer.platformCents, 1208);
    books = acceptLicense(books, { actorCid: "cid_alex", licenseId: offer.id, at });
    assert.equal(books.sales[0]?.ownerCents, 6842);
    assert.equal(books.sales[0]?.platformCents, 1208);
    assert.equal(books.platformCents, 1208);
  });

  it("refuses to accept when the dataset share no longer matches the stored split", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at });
    const offer = books.licenses[0];
    assert.ok(offer);
    books = { ...books, datasets: books.datasets.map((item) => ({ ...item, revSharePct: 90 })) };
    assert.throws(
      () => acceptLicense(books, { actorCid: "cid_alex", licenseId: offer.id, at }),
      /Stored split does not match integer 85\/15/,
    );
    assert.equal(books.sales.length, 0);
    assert.equal(books.platformCents, 0);
  });

  it("refuses an offer when the dataset owner share is outside 0 to 100 percent", () => {
    let books = recordExistingListing(emptyBooks(), sample());
    books = { ...books, datasets: books.datasets.map((item) => ({ ...item, revSharePct: 101 })) };
    assert.throws(
      () => offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at }),
      /owner share must be an integer percent/,
    );
    assert.equal(books.licenses.length, 0);
  });
});

describe("publish opt-in guards", () => {
  const at = "2026-11-06T00:00:00.000Z";
  const base = {
    actorCid: "cid_alex",
    product: "cumulus" as const,
    title: "Unit aggregates",
    description: "Synthetic rows for the publish tests.",
    rows: [
      { category: "photos", count: 2 },
      { category: "archive", count: 5 },
    ],
    scopes: ["usage_metrics"],
    licenseTerms: "CDAT-research-1y",
    priceUsd: 1,
    region: "iad" as const,
    modality: "aggregate" as const,
    topics: { storage: 1 },
    recipe: { drop: [], redact: [], bucket: [] },
    at,
  };

  it("refuses to publish a listing with no opted-in scope, and records nothing", () => {
    const books = emptyBooks();
    assert.throws(() => publishDataset(books, { ...base, scopes: [] }), /Opt in to at least one scope/);
    assert.equal(books.datasets.length, 0);
    assert.equal(books.consents.length, 0);
  });

  it("refuses a zero price, and records nothing", () => {
    const books = emptyBooks();
    assert.throws(
      () => publishDataset(books, { ...base, priceUsd: 0 }),
      /Price must be a positive number of cents/,
    );
    assert.equal(books.datasets.length, 0);
  });

  it("refuses to publish as a tenant that is not in the preview roster", () => {
    assert.throws(() => publishDataset(emptyBooks(), { ...base, actorCid: "cid_nobody" }), /Unknown preview tenant cid_nobody/);
  });

  it("consents only to the scopes chosen at publish, and keeps its own copy of them", () => {
    const scopes = ["usage_metrics"];
    const books = publishDataset(emptyBooks(), { ...base, scopes });
    scopes.push("workflow_stats");
    const dataset = books.datasets[0];
    assert.ok(dataset);
    assert.deepEqual(dataset.scopes, ["usage_metrics"]);
    assert.equal(dataset.revSharePct, REV_SHARE);
    assert.equal(dataset.status, "listed");
    assert.equal(books.consents.length, 1);
    assert.equal(books.consents[0]?.granted, true);
    assert.deepEqual(books.consents[0]?.scopes, ["usage_metrics"]);
    assert.equal(books.licenses.length, 0);
    assert.equal(books.sales.length, 0);
  });

  it("keeps each consent scope once, so a duplicate cannot leave a second grant behind", () => {
    const books = publishDataset(emptyBooks(), { ...base, scopes: ["usage_metrics", "usage_metrics"] });
    const dataset = books.datasets[0];
    assert.deepEqual(dataset?.scopes, ["usage_metrics"]);
    assert.equal(books.consents[0]?.decisions.length, 1);
    assert.equal(books.audit.filter((event) => event.action === "scope_grant").length, 1);
  });

  it("refuses a scope name that is not plain snake_case, and records nothing", () => {
    for (const scope of ["Usage Metrics", "usage-metrics", "../secrets", "", "a".repeat(65)]) {
      const books = emptyBooks();
      assert.throws(() => publishDataset(books, { ...base, scopes: [scope] }), /Invalid scope name/, scope);
      assert.equal(books.datasets.length, 0);
      assert.equal(books.consents.length, 0);
    }
  });
});

describe("soulbound CDAT guards", () => {
  const at = "2026-11-07T00:00:00.000Z";

  function acceptedBooks() {
    let books = recordExistingListing(emptyBooks(), sample());
    books = offerLicense(books, { actorCid: "cid_harbor", datasetId: "ds_unit", at });
    const offer = books.licenses[0];
    assert.ok(offer);
    books = acceptLicense(books, { actorCid: "cid_alex", licenseId: offer.id, at });
    return { books, offerId: offer.id };
  }

  it("a third party cannot record a rejected transfer, and nothing is audited", () => {
    const { books } = acceptedBooks();
    const token = books.tokens[0];
    assert.ok(token);
    const auditBefore = books.audit.length;
    assert.throws(
      () =>
        recordRejectedTransfer(books, {
          actorCid: "cid_kepler",
          tokenId: token.tokenId,
          toCid: "cid_kepler",
          at,
        }),
      TenantIsolationError,
    );
    assert.equal(books.audit.length, auditBefore);
    assert.equal(books.tokens[0]?.licensee, "cid_harbor");
  });

  it("an unknown CDAT cannot be the subject of a transfer record", () => {
    const { books } = acceptedBooks();
    assert.throws(
      () =>
        recordRejectedTransfer(books, {
          actorCid: "cid_harbor",
          tokenId: "tok_missing",
          toCid: "cid_north",
          at,
        }),
      LifecycleError,
    );
  });

  it("a rejected transfer leaves the licensee's read access unchanged", () => {
    const { books } = acceptedBooks();
    const token = books.tokens[0];
    assert.ok(token);
    const rejected = recordRejectedTransfer(books, {
      actorCid: "cid_harbor",
      tokenId: token.tokenId,
      toCid: "cid_north",
      at,
    });
    assert.equal(rejected.tokens[0]?.licensee, "cid_harbor");
    assert.equal(rejected.tokens[0]?.burned, false);
    assert.equal(readRows(rejected, "cid_harbor", "ds_unit").length, 2);
  });

  it("the licensee loses read access once the CDAT is burned", () => {
    const { books, offerId } = acceptedBooks();
    assert.equal(readRows(books, "cid_harbor", "ds_unit").length, 2);
    const revoked = revokeLicense(books, {
      actorCid: "cid_alex",
      licenseId: offerId,
      at: "2026-11-07T05:00:00.000Z",
    });
    assert.equal(revoked.tokens[0]?.burned, true);
    assert.throws(() => readRows(revoked, "cid_harbor", "ds_unit"), TenantIsolationError);
  });
});

describe("seed chain and catalog stream", () => {
  it("links the preview ledger and places an open offer on Alex's listing", () => {
    const books = seedBooks();
    let prev = "firmament_genesis";
    for (const entry of books.ledger) {
      assert.equal(entry.prev, prev);
      prev = entry.hash;
    }
    const open = books.licenses.find((license) => license.phase === "offered");
    assert.equal(open?.datasetId, "ds_firm");
    assert.equal(open?.licenseeCid, "cid_north");
    assert.equal(open?.ownerCid, SESSION_CID);
    const held = books.tokens.find((token) => token.datasetId === "ds_spectre");
    assert.equal(held?.licensee, "cid_harbor");
    assert.equal(held?.soulbound, true);
  });

  it("round-trips a mock SSE asset tick", () => {
    const dataset = seedBooks().datasets.find((item) => item.id === "ds_optical");
    assert.ok(dataset);
    const fix = {
      id: "asset_ds_optical",
      datasetId: dataset.id,
      title: dataset.title,
      kind: "asset" as const,
      ...positionOf(dataset),
    };
    const moved = drift(fix, 1);
    assert.notEqual(moved.lat, fix.lat);
    const tick = {
      id: moved.id,
      datasetId: moved.datasetId,
      lat: moved.lat,
      lon: moved.lon,
      at: "2026-11-07T00:00:00.000Z",
      seq: 1,
    };
    assert.deepEqual(decodeSse(encodeSse(tick)), tick);
    assert.equal(decodeSse("event: asset\n\n"), null);
  });
});

describe("drive client", () => {
  it("calls the /api/drive routes with a purpose header", () => {
    assert.equal(driveObjectUrl("drive"), "/api/drive/v1/objects/drive");
    assert.equal(driveObjectUrl("drive", "notes.txt"), "/api/drive/v1/objects/drive/notes.txt");
    assert.deepEqual(driveHeaders("token-demo", "drive.write"), {
      authorization: "Bearer token-demo",
      "x-cumulus-purpose": "drive.write",
    });
    assert.equal(
      previewShareHref("https://cloud.cumuluscloud.app/v1/shared?shareId=shr_1&exp=1&sig=abc"),
      "/api/drive/v1/shared?shareId=shr_1&exp=1&sig=abc",
    );
  });
});
