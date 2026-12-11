import type {
  AuditEvent,
  CdatToken,
  ConsentRecord,
  Dataset,
  LedgerEntry,
  LicenseRecord,
  LicenseSale,
  Payout,
} from "@/lib/exchange/model";

/** The books the Exchange preview keeps in localStorage (money in cents). */
export interface SavedBooks {
  datasets: Dataset[];
  consents: ConsentRecord[];
  licenses: LicenseRecord[];
  sales: LicenseSale[];
  tokens: CdatToken[];
  payouts: Payout[];
  ledger: LedgerEntry[];
  audit: AuditEvent[];
  wallets: Record<string, number>;
  platformCents: number;
  nextOnchainId: number;
}

const PERSISTED_ARRAYS = ["datasets", "consents", "licenses", "sales", "tokens", "payouts", "ledger", "audit"] as const;

type FieldKind = "string" | "number" | "boolean" | "array" | "object";

/**
 * Fields the views and actions read without a guard, per list. A snapshot from an older build with
 * the same top-level shape but records missing one of these would pass a shallow check and then
 * throw on every render (dataset.columns[0], consent.scopes.map), staying in localStorage for good.
 */
const REQUIRED_FIELDS: Record<(typeof PERSISTED_ARRAYS)[number], Record<string, FieldKind>> = {
  datasets: {
    id: "string",
    ownerCid: "string",
    title: "string",
    status: "string",
    columns: "array",
    rows: "array",
    scopes: "array",
    priceUsd: "number",
    revSharePct: "number",
    topics: "object",
  },
  consents: { id: "string", cid: "string", datasetId: "string", granted: "boolean", scopes: "array", decisions: "array" },
  licenses: {
    id: "string",
    datasetId: "string",
    ownerCid: "string",
    licenseeCid: "string",
    phase: "string",
    scopes: "array",
    amountCents: "number",
    ownerCents: "number",
    platformCents: "number",
  },
  sales: { id: "string", datasetId: "string", buyerId: "string", amountCents: "number", ownerCents: "number", platformCents: "number" },
  tokens: { tokenId: "string", datasetId: "string", saleId: "string", onchainId: "number", burned: "boolean" },
  payouts: { saleId: "string", cid: "string", amountCents: "number", paid: "boolean" },
  ledger: { index: "number", hash: "string", prev: "string", type: "string" },
  audit: { id: "string", at: "string", action: "string", subjectId: "string" },
};

function hasKind(value: unknown, kind: FieldKind): boolean {
  switch (kind) {
    case "array":
      return Array.isArray(value);
    case "object":
      return Boolean(value) && typeof value === "object" && !Array.isArray(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    default:
      return typeof value === kind;
  }
}

/**
 * Saved books from localStorage, or null when the snapshot is not one this build
 * wrote (missing lists or money fields would otherwise crash the views on render).
 */
export function parsePersisted(raw: string): SavedBooks | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const books = parsed as Record<string, unknown>;
  // Every list must hold records: a null or a bare value inside one crashes the views on `.id`.
  const isRecord = (item: unknown) => Boolean(item) && typeof item === "object" && !Array.isArray(item);
  if (!PERSISTED_ARRAYS.every((key) => Array.isArray(books[key]) && (books[key] as unknown[]).every(isRecord))) return null;
  for (const key of PERSISTED_ARRAYS) {
    const fields = Object.entries(REQUIRED_FIELDS[key]);
    const complete = (books[key] as Record<string, unknown>[]).every((item) =>
      fields.every(([field, kind]) => hasKind(item[field], kind)),
    );
    if (!complete) return null;
  }
  const wallets = books.wallets;
  if (!wallets || typeof wallets !== "object" || Array.isArray(wallets)) return null;
  if (!Object.values(wallets).every((cents) => typeof cents === "number" && Number.isFinite(cents))) return null;
  if (typeof books.platformCents !== "number" || !Number.isFinite(books.platformCents)) return null;
  if (typeof books.nextOnchainId !== "number" || !Number.isInteger(books.nextOnchainId)) return null;
  return {
    datasets: books.datasets as Dataset[],
    consents: books.consents as ConsentRecord[],
    licenses: books.licenses as LicenseRecord[],
    sales: books.sales as LicenseSale[],
    tokens: books.tokens as CdatToken[],
    payouts: books.payouts as Payout[],
    ledger: books.ledger as LedgerEntry[],
    audit: books.audit as AuditEvent[],
    wallets: wallets as Record<string, number>,
    platformCents: books.platformCents,
    nextOnchainId: books.nextOnchainId,
  };
}
