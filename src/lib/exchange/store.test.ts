import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  activeLicense,
  heldTokens,
  readableDatasets,
  useExchange,
  visibleAudit,
  visibleDatasets,
} from "@/lib/exchange/store";
import { SESSION_CID, type CdatToken } from "@/lib/exchange/model";

const get = () => useExchange.getState();

function token(overrides: Partial<CdatToken> = {}): CdatToken {
  return {
    tokenId: "cdat_t",
    onchainId: 1,
    datasetId: "ds_x",
    saleId: "sale_x",
    licensee: SESSION_CID,
    ownerCid: "cid_harbor",
    terms: "t",
    amountUsd: 1,
    issuedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    burned: false,
    soulbound: true,
    transferable: false,
    ...overrides,
  } as CdatToken;
}

describe("exchange store (node, no window)", () => {
  beforeEach(() => get().reset());

  it("reset seeds the books and is safe without localStorage", () => {
    const state = get();
    assert.equal(state.view, "market");
    assert.equal(state.actorCid, SESSION_CID);
    assert.ok(state.datasets.length > 5);
    assert.equal(state.notice, "Demo reset.");
    // hydrate/hydrateGeo are no-ops server-side.
    state.hydrate();
    state.hydrateGeo();
    assert.equal(get().datasets.length, state.datasets.length);
  });

  it("setActor rejects unknown tenants and keeps the current actor", () => {
    get().setActor("cid_mallory");
    assert.equal(get().actorCid, SESSION_CID);
    assert.match(get().notice, /Unknown preview tenant/);
    get().setActor("cid_harbor");
    assert.equal(get().actorCid, "cid_harbor");
    assert.equal(get().walletUsd, (get().wallets.cid_harbor ?? 0) / 100);
  });

  it("visibleDatasets filters by product/region/cloud cover and ranks by search", () => {
    const all = visibleDatasets(get());
    assert.ok(all.length > 0);
    for (const d of all) assert.ok(d.status === "listed" || d.status === "sold");
    // Listed before sold, then alphabetical when not searching.
    const firstSold = all.findIndex((d) => d.status === "sold");
    if (firstSold >= 0) assert.ok(all.slice(firstSold).every((d) => d.status === "sold"));

    const product = all[0].product;
    get().setProduct(product);
    assert.ok(visibleDatasets(get()).every((d) => d.product === product));
    get().setProduct("all");

    get().setCloudMax(-1);
    assert.ok(visibleDatasets(get()).every((d) => d.cloudCover === undefined));
    get().setCloudMax(100);

    get().setSearch("zzzz qqqq xyzzy");
    assert.deepEqual(visibleDatasets(get()), []);
    get().setSearch("   ");
    assert.equal(visibleDatasets(get()).length, all.length);
  });

  it("offer -> accept -> query -> settle -> revoke consent runs end to end", () => {
    const owner = get().datasets.find((d) => d.id === "ds_storage")!;
    assert.ok(owner, "seed has ds_storage");
    const buyer = owner.ownerCid === "cid_harbor" ? "cid_kepler" : "cid_harbor";

    // Buyer cannot read before licensing; runQuery surfaces the refusal.
    get().setActor(buyer);
    get().setQueryDataset("ds_storage");
    get().runQuery();
    assert.deepEqual(get().queryRows, []);
    assert.equal(get().view, "detail");
    assert.equal(get().selectedId, "ds_storage");

    get().license("ds_storage");
    assert.equal(get().view, "licenses");
    const offer = get().licenses.find((l) => l.datasetId === "ds_storage" && l.licenseeCid === buyer);
    assert.ok(offer, "offer recorded");
    assert.equal(activeLicense(get().tokens, "ds_storage", buyer), false);

    // Only the owner may accept.
    get().accept(offer.id);
    assert.equal(activeLicense(get().tokens, "ds_storage", buyer), false);
    get().setActor(owner.ownerCid);
    get().accept(offer.id);
    assert.equal(activeLicense(get().tokens, "ds_storage", buyer), true);
    assert.ok(heldTokens(get().tokens, buyer).some((t) => t.datasetId === "ds_storage"));

    get().setActor(buyer);
    assert.ok(readableDatasets(get()).some((d) => d.id === "ds_storage"));
    get().runQuery();
    assert.ok(get().queryRows.length > 0);
    assert.ok(get().receipt.length > 0);
    assert.match(get().notice, /row/);

    // Switching tenant drops the shown result: the next tenant must not see rows read under another's license.
    get().setActor("cid_north");
    assert.deepEqual(get().queryRows, []);
    assert.equal(get().receipt, "");

    // Owner settles the sale; the owner wallet grows.
    get().setActor(owner.ownerCid);
    const sale = get().sales.find((s) => s.datasetId === "ds_storage" && s.buyerId === buyer);
    assert.ok(sale, "sale recorded");
    const before = get().wallets[owner.ownerCid] ?? 0;
    get().settle(sale.id);
    assert.ok((get().wallets[owner.ownerCid] ?? 0) > before);
    assert.equal(get().walletUsd, get().wallets[owner.ownerCid] / 100);

    // Revoking every live scope closes the buyer's access.
    get().revoke("ds_storage");
    get().revoke("ds_storage");
    assert.equal(get().notice, "No live scope to revoke.");
    get().setActor(buyer);
    get().runQuery();
    assert.deepEqual(get().queryRows, []);
    assert.ok(visibleAudit(get()).length > 0);
  });

  it("runQuery with an unknown dataset asks to pick one", () => {
    get().setQueryDataset("ds_missing");
    get().runQuery();
    assert.equal(get().notice, "Pick a dataset.");
    assert.deepEqual(get().queryRows, []);
  });

  it("setScopeGrant is a no-op when the decision already matches", () => {
    const consent = get().consents[0];
    const decision = consent.decisions[0];
    const ledgerLen = get().ledger.length;
    get().setScopeGrant(consent.datasetId, decision.scope, decision.granted);
    assert.equal(get().ledger.length, ledgerLen);
  });

  it("activeLicense ignores burned, expired and other-licensee tokens", () => {
    assert.equal(activeLicense([token()], "ds_x"), true);
    assert.equal(activeLicense([token({ burned: true })], "ds_x"), false);
    assert.equal(activeLicense([token({ expiresAt: "2000-01-01T00:00:00.000Z" })], "ds_x"), false);
    assert.equal(activeLicense([token({ licensee: "cid_kepler" })], "ds_x"), false);
    assert.equal(activeLicense([token()], "ds_y"), false);
  });
});

describe("exchange store across tabs", () => {
  it("a save in another tab reloads this tab's books before its next action", () => {
    const saved = new Map<string, string>();
    const target = new EventTarget();
    const fakeWindow = Object.assign(target, {
      localStorage: {
        getItem: (key: string) => saved.get(key) ?? null,
        setItem: (key: string, value: string) => void saved.set(key, value),
        removeItem: (key: string) => void saved.delete(key),
      },
    });
    const globals = globalThis as { window?: unknown };
    globals.window = fakeWindow;
    try {
      get().reset();
      get().hydrate();
      const key = [...saved.keys()].find((name) => name.startsWith("cumulus-exchange"));
      assert.ok(key, "reset saved the books");
      // Another tab settles: it writes books with a different platform balance.
      const other = JSON.parse(saved.get(key)!) as { platformCents: number };
      other.platformCents += 12_345;
      const value = JSON.stringify(other);
      saved.set(key, value);
      const event = Object.assign(new Event("storage"), { key, newValue: value });
      target.dispatchEvent(event);
      assert.equal(get().platformCents, other.platformCents, "this tab picked up the other tab's books");
      // Unrelated keys are ignored.
      target.dispatchEvent(Object.assign(new Event("storage"), { key: "other", newValue: "{}" }));
      assert.equal(get().platformCents, other.platformCents);
    } finally {
      delete globals.window;
    }
  });
});

describe("exchange store license term", () => {
  it("loading books with an expired license puts its dataset back on the market and saves that", () => {
    const saved = new Map<string, string>();
    const fakeWindow = Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (key: string) => saved.get(key) ?? null,
        setItem: (key: string, value: string) => void saved.set(key, value),
        removeItem: (key: string) => void saved.delete(key),
      },
    });
    const globals = globalThis as { window?: unknown };
    globals.window = fakeWindow;
    try {
      get().reset();
      const key = [...saved.keys()].find((name) => name.startsWith("cumulus-exchange"));
      assert.ok(key, "reset saved the books");
      const books = JSON.parse(saved.get(key)!) as { datasets: { id: string; status: string }[]; tokens: CdatToken[] };
      const dataset = books.datasets.find((d) => d.status === "listed")!;
      dataset.status = "sold";
      books.tokens.unshift(
        token({ tokenId: "cdat_old", datasetId: dataset.id, expiresAt: "2020-01-01T00:00:00.000Z" }),
      );
      saved.set(key, JSON.stringify(books));
      get().hydrate();
      assert.equal(get().datasets.find((d) => d.id === dataset.id)?.status, "listed");
      const after = JSON.parse(saved.get(key)!) as typeof books;
      assert.equal(after.datasets.find((d) => d.id === dataset.id)?.status, "listed", "the lapse was saved");
    } finally {
      delete globals.window;
    }
  });
});
