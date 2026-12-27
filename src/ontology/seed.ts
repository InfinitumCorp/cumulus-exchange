import { OntologyRegistry } from "./registry.ts";

// The Cumulus Exchange domain, defined once so agents and APIs share the same
// meaning of an Account, an Order or "volume". Money is integer cents, as
// elsewhere in the exchange code (see dollarsToCents in src/lib/exchange).

export const ORDER_STATUSES = ["open", "partially_filled", "filled", "cancelled", "rejected"] as const;
export const OPEN_ORDER_STATUSES = ["open", "partially_filled"] as const;

export function seedExchangeOntology(registry: OntologyRegistry = new OntologyRegistry()): OntologyRegistry {
  registry.registerObjectType({
    id: "Account",
    displayName: "Account",
    description: "A trading account belonging to one Cumulus ID holder.",
    primaryKey: "account_id",
    tags: ["exchange", "pii"],
    properties: {
      account_id: { type: "string", required: true },
      display_name: { type: "string", required: true },
      email: { type: "string", sensitive: true },
      tier: { type: "string", enum: ["retail", "professional", "institutional"], required: true },
      status: { type: "string", enum: ["active", "suspended", "closed"], required: true },
      created_at: { type: "datetime", required: true },
    },
  });
  registry.registerObjectType({
    id: "Asset",
    displayName: "Asset",
    description: "A tradable instrument listed on the exchange.",
    primaryKey: "symbol",
    tags: ["exchange", "reference"],
    properties: {
      symbol: { type: "string", required: true },
      name: { type: "string", required: true },
      asset_class: { type: "string", enum: ["data_license", "compute", "storage", "currency"], required: true },
      tick_size_cents: { type: "integer", required: true },
      listed: { type: "boolean", required: true },
    },
  });
  registry.registerObjectType({
    id: "Wallet",
    displayName: "Wallet",
    description: "Custodied balance of one asset held for an account.",
    primaryKey: "wallet_id",
    tags: ["exchange", "custody"],
    properties: {
      wallet_id: { type: "string", required: true },
      asset_symbol: { type: "string", required: true },
      balance_cents: { type: "integer", required: true, sensitive: true },
      held_cents: { type: "integer", required: true, sensitive: true },
    },
  });
  registry.registerObjectType({
    id: "Order",
    displayName: "Order",
    description: "A limit or market order placed by an account.",
    primaryKey: "order_id",
    tags: ["exchange", "trading"],
    properties: {
      order_id: { type: "string", required: true },
      account_id: { type: "string", required: true },
      asset_symbol: { type: "string", required: true },
      side: { type: "string", enum: ["buy", "sell"], required: true },
      order_type: { type: "string", enum: ["limit", "market"], required: true },
      quantity: { type: "number", required: true },
      filled_quantity: { type: "number", required: true },
      limit_price_cents: { type: "integer" },
      status: { type: "string", enum: ORDER_STATUSES, required: true },
      placed_at: { type: "datetime", required: true },
    },
  });
  registry.registerObjectType({
    id: "Trade",
    displayName: "Trade",
    description: "An execution matching a buy order against a sell order.",
    primaryKey: "trade_id",
    tags: ["exchange", "trading"],
    properties: {
      trade_id: { type: "string", required: true },
      asset_symbol: { type: "string", required: true },
      account_id: { type: "string", required: true, description: "Account whose P&L this trade books." },
      side: { type: "string", enum: ["buy", "sell"], required: true },
      price_cents: { type: "integer", required: true },
      quantity: { type: "number", required: true },
      realized_pnl_cents: { type: "integer", required: true },
      fee_cents: { type: "integer", required: true },
      executed_at: { type: "datetime", required: true },
    },
  });
  registry.registerObjectType({
    id: "LedgerEntry",
    displayName: "Ledger entry",
    description: "An append-only double-entry ledger line.",
    primaryKey: "entry_id",
    tags: ["exchange", "ledger"],
    properties: {
      entry_id: { type: "string", required: true },
      account_id: { type: "string", required: true },
      asset_symbol: { type: "string", required: true },
      amount_cents: { type: "integer", required: true },
      direction: { type: "string", enum: ["debit", "credit"], required: true },
      entry_hash: { type: "string", required: true },
      recorded_at: { type: "datetime", required: true },
    },
  });

  registry.registerLinkType({
    id: "owns",
    displayName: "owns",
    description: "An account owns its wallets; each wallet has exactly one owner.",
    sourceType: "Account",
    targetType: "Wallet",
    cardinality: "1:N",
    directional: true,
  });
  registry.registerLinkType({
    id: "placed_by",
    displayName: "placed by",
    description: "Every order is placed by exactly one account.",
    sourceType: "Order",
    targetType: "Account",
    cardinality: "N:1",
    directional: true,
  });
  registry.registerLinkType({
    id: "fills",
    displayName: "fills",
    description: "A trade fills a buy and a sell order; an order may be filled by many trades.",
    sourceType: "Trade",
    targetType: "Order",
    cardinality: "N:M",
    directional: true,
  });
  registry.registerLinkType({
    id: "records",
    displayName: "records",
    description: "Ledger entries record the cash/asset legs of a trade.",
    sourceType: "LedgerEntry",
    targetType: "Trade",
    cardinality: "N:1",
    directional: true,
  });

  registry.registerMetric({
    id: "volume",
    displayName: "Traded volume",
    description: "Gross notional traded: sum of price_cents x quantity over all trades.",
    objectType: "Trade",
    aggregation: "sum",
    measure: { multiply: ["price_cents", "quantity"] },
    unit: "cents",
    owner: "exchange-ops",
  });
  registry.registerMetric({
    id: "realised_pnl",
    displayName: "Realised P&L",
    description: "Sum of realized_pnl_cents booked on executed trades (fees reported separately).",
    objectType: "Trade",
    aggregation: "sum",
    measure: "realized_pnl_cents",
    unit: "cents",
    owner: "exchange-risk",
  });
  registry.registerMetric({
    id: "open_order_count",
    displayName: "Open orders",
    description: "Number of orders still working on the book (open or partially filled).",
    objectType: "Order",
    aggregation: "count",
    filter: [{ property: "status", op: "in", value: [...OPEN_ORDER_STATUSES] }],
    owner: "exchange-ops",
  });
  return registry;
}
