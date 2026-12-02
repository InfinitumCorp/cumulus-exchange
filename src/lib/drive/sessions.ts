/** One signed-in device as `GET /api/drive/ops?op=sessions` returns it. Tokens are never included. */
export type DriveSessionRow = {
  id: string;
  createdAt: string;
  expiresAt: string;
  userAgent: string | null;
  current: boolean;
};

/**
 * A short, readable name for a device from its stored user agent. The raw string is never shown,
 * so the list stays readable and does not echo long fingerprint-like text.
 */
export function sessionDeviceLabel(userAgent: string | null): string {
  if (!userAgent || !userAgent.trim()) return "Unknown device";
  const ua = userAgent;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const os = /iPhone|iPad|iPod/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X|Macintosh/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return os ? `${browser} on ${os}` : browser;
}

/** The action label for one device row: the current device is signed out the same way as the others. */
export function sessionActionLabel(session: DriveSessionRow): string {
  return session.current ? "Sign out this device" : "Sign out";
}
