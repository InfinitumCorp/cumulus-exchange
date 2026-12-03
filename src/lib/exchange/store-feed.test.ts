import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CdatToken, Dataset } from "./model.ts";
import { SESSION_CID } from "./model.ts";
import { activeLicense, heldTokens, readableDatasets, visibleDatasets } from "./store.ts";
import { seedDatasets } from "./seed.ts";

const FAR_FUTURE = "2099-01-01T00:00:00.000Z";
const LONG_AGO = "2000-01-01T00:00:00.000Z";

function dataset(id: string, overrides: Partial<Dataset> = {}): Dataset {
  const base = seedDatasets()[0];
  assert.ok(base, "seed has at least one dataset");
  return { ...base, id, title: `Dataset ${id}`, ownerCid: "cid_owner", ...overrides };
}

function token(overrides: Partial<CdatToken> = {}): CdatToken {
  return {
    tokenId: "cdat_1",
    onchainId: 1,
    datasetId: "ds_1",
    saleId: "sale_1",
    licensee: SESSION_CID,
    ownerCid: "cid_owner",
    terms: "30d",
    amountUsd: 10,
    issuedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: FAR_FUTURE,
    burned: false,
    soulbound: true,
    transferable: false,
    ...overrides,
  };
}

// The store-level feed the UI reads. canRead and isActiveToken are tested in model.test.ts;
// these pin the wrappers that decide what the market and the Licenses tab show.
describe("Exchange feed (store)", () => {
  it("shows only listed and sold datasets in the market, never drafts or revoked ones", () => {
    const state = {
      datasets: [
        dataset("ds_listed", { status: "listed" }),
        dataset("ds_sold", { status: "sold" }),
        dataset("ds_draft", { status: "draft" }),
        dataset("ds_revoked", { status: "revoked" }),
      ],
      product: "all",
      modality: "all",
      region: "all",
      cloudMax: 100,
      search: "",
    } as unknown as Parameters<typeof visibleDatasets>[0];
    const ids = visibleDatasets(state).map((d) => d.id).sort();
    assert.deepEqual(ids, ["ds_listed", "ds_sold"]);
  });

  it("reads a dataset only through an active token held by the viewer, or as its owner", () => {
    const owned = dataset("ds_owned", { ownerCid: SESSION_CID });
    const licensed = dataset("ds_licensed", { ownerCid: "cid_owner" });
    const other = dataset("ds_other", { ownerCid: "cid_owner" });
    const tokens = [
      token({ datasetId: "ds_licensed" }),
      token({ tokenId: "cdat_2", datasetId: "ds_other", licensee: "cid_someone_else" }),
    ];
    const ids = readableDatasets({ datasets: [owned, licensed, other], tokens, actorCid: SESSION_CID }).map(
      (d) => d.id,
    );
    assert.deepEqual(ids, ["ds_owned", "ds_licensed"]);
  });

  it("stops reading once the viewer's token is burned or expired", () => {
    const licensed = dataset("ds_licensed", { ownerCid: "cid_owner" });
    const burned = [token({ datasetId: "ds_licensed", burned: true })];
    const expired = [token({ datasetId: "ds_licensed", expiresAt: LONG_AGO })];
    assert.deepEqual(readableDatasets({ datasets: [licensed], tokens: burned, actorCid: SESSION_CID }), []);
    assert.deepEqual(readableDatasets({ datasets: [licensed], tokens: expired, actorCid: SESSION_CID }), []);
  });

  it("defaults the viewer to the session person when no actor is given", () => {
    const licensed = dataset("ds_licensed", { ownerCid: "cid_owner" });
    const tokens = [token({ datasetId: "ds_licensed" })];
    assert.deepEqual(
      readableDatasets({ datasets: [licensed], tokens }).map((d) => d.id),
      ["ds_licensed"],
    );
  });

  it("reports an active license for the viewer only, and lists only their own tokens", () => {
    const tokens = [
      token({ tokenId: "mine", datasetId: "ds_1" }),
      token({ tokenId: "theirs", datasetId: "ds_1", licensee: "cid_someone_else" }),
      token({ tokenId: "dead", datasetId: "ds_2", burned: true }),
    ];
    assert.equal(activeLicense(tokens, "ds_1"), true);
    assert.equal(activeLicense(tokens, "ds_1", "cid_someone_else"), true);
    assert.equal(activeLicense(tokens, "ds_2"), false);
    assert.equal(activeLicense(tokens, "ds_1", "cid_stranger"), false);
    assert.deepEqual(
      heldTokens(tokens).map((t) => t.tokenId),
      ["mine", "dead"],
    );
  });
});
