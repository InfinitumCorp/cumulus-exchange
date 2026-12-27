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
  const wallets = books.wallets;
  if (!wallets || typeof wallets !== "object" || Array.isArray(wallets)) return null;
  if (!Object.values(wallets).every((cents) => typeof cents === "number" && Number.isFinite(cents))) return null;
  if (typeof books.platformCents !== "number" || !Number.isFinite(books.platformCents)) return null;
  if (typeof books.nextOnchainId !== "number" || !Number.isSafeInteger(books.nextOnchainId) || books.nextOnchainId < 1) return null;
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
