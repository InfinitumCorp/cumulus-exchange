const ALLOWED = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/json",
  "video/mp4",
  "video/webm",
  "application/vnd.cumulus.sealed",
] as const;

export type AllowedType = (typeof ALLOWED)[number];

export function isAllowedType(value: string): value is AllowedType {
  return (ALLOWED as readonly string[]).includes(value);
}

function startsWith(bytes: Uint8Array, sig: number[]): boolean {
  if (bytes.length < sig.length) return false;
  return sig.every((byte, index) => bytes[index] === byte);
}

function ascii(bytes: Uint8Array, count: number): string {
  return String.fromCharCode(...bytes.slice(0, count));
}

function decodeText(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.includes("\u0000")) throw new Error("nul");
  const head = text.trimStart().slice(0, 64).toLowerCase();
  if (head.startsWith("<svg") || head.startsWith("<html") || head.startsWith("<!doctype html")) {
    throw new Error("markup");
  }
  return text;
}

/** True when the bytes match the declared allowlisted type. */
export function magicMatches(mediaType: AllowedType, bytes: Uint8Array): boolean {
  try {
    if (mediaType === "image/jpeg") return startsWith(bytes, [0xff, 0xd8, 0xff]);
    if (mediaType === "image/png") {
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    }
    if (mediaType === "image/gif") {
      const head = ascii(bytes, 6);
      return head === "GIF87a" || head === "GIF89a";
    }
    if (mediaType === "image/webp") {
      return ascii(bytes, 4) === "RIFF" && ascii(bytes.slice(8), 4) === "WEBP";
    }
    if (mediaType === "application/pdf") return ascii(bytes, 5) === "%PDF-";
    if (mediaType === "video/mp4") return bytes.length > 12 && ascii(bytes.slice(4), 4) === "ftyp";
    if (mediaType === "video/webm") return startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3]);
    if (mediaType === "application/vnd.cumulus.sealed") {
      return ascii(bytes, 4) === "CMLS" && bytes[4] === 1 && bytes.length >= 33;
    }
    if (mediaType === "text/plain" || mediaType === "text/csv") {
      decodeText(bytes);
      return true;
    }
    JSON.parse(decodeText(bytes));
    return true;
  } catch {
    return false;
  }
}

function isForbiddenNameChar(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  // Bidi embeddings/overrides/isolates and marks: "invoice‮fdp.exe" shows as "invoiceexe.pdf".
  const bidi =
    (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0x200e || code === 0x200f;
  return code <= 31 || code === 127 || bidi || char === "\\" || char === "/";
}

/** Lone UTF-16 surrogates become U+FFFD: they cannot be encoded (encodeURIComponent throws). */
function wellFormed(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "�");
}

const MAX_NAME = 180;

const SEALED_NAME = /^cmls1\.[A-Za-z0-9_-]{16,400}$/;

/** A client-sealed label is stored as opaque text. Plain labels are still cleaned. */
export function acceptDisplayName(raw: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (SEALED_NAME.test(trimmed)) return trimmed;
  return sanitizeDisplayName(trimmed);
}

/** Private display label. Never used as a filesystem path. */
export function sanitizeDisplayName(raw: string | null): string {
  let cleaned = "";
  for (const char of wellFormed(raw ?? "")) {
    if (!isForbiddenNameChar(char)) cleaned += char;
  }
  cleaned = cleaned.replace(/\.\./g, "").trim().slice(0, MAX_NAME);
  // The cut must not split a surrogate pair: half an emoji made every download of the file a 500.
  if (/[\uD800-\uDBFF]$/.test(cleaned)) cleaned = cleaned.slice(0, -1).trimEnd();
  return cleaned.length > 0 ? cleaned : "file";
}
