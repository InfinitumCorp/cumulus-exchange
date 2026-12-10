export const PREVIEW_CLASSES = ["image", "pdf", "text", "video", "note", "other"] as const;

export type PreviewClass = (typeof PREVIEW_CLASSES)[number];

export function previewClassFor(mediaType: string, name = ""): PreviewClass {
  const type = mediaType.toLowerCase();
  if (type.startsWith("image/")) return "image";
  if (type === "application/pdf") return "pdf";
  if (type.startsWith("video/")) return "video";
  if (name.endsWith(".note")) return "note";
  if (type === "text/plain" || type === "text/csv" || type === "application/json") return "text";
  return "other";
}

export function isPreviewClass(value: string): value is PreviewClass {
  return (PREVIEW_CLASSES as readonly string[]).includes(value);
}

/** Client-side name search. Sealed names are matched only after they are opened locally. */
export function nameMatches(name: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return name.toLowerCase().includes(needle);
}

const OPENED_MEDIA_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  pdf: "application/pdf",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ogv: "video/ogg",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  note: "text/plain",
};

/**
 * Media type for a file opened (decrypted) on this device. The server only ever saw
 * the sealed media type, so the type comes from the opened name, limited to the
 * preview class the file was stored with. Anything that could run script when the
 * blob URL is opened (HTML, SVG, XML) stays application/octet-stream.
 */
export function openedMediaType(name: string, previewClass: string | null | undefined): string {
  const dot = name.lastIndexOf(".");
  const extension = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  const type = OPENED_MEDIA_TYPES[extension];
  if (!type) return "application/octet-stream";
  if (previewClass && previewClass !== "other" && previewClassFor(type, name) !== previewClass) {
    return "application/octet-stream";
  }
  return type;
}
