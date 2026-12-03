/**
 * Privacy-first Amplitude settings, kept free of SDK imports so the consent-relevant
 * invariants can be tested under plain Node. Page views and sessions only.
 * Nothing here enables autocapture beyond those two, session replay, remote config,
 * diagnostics or IP tracking. Change these only with a store-review note in PROGRESS.md.
 */

export const PRIVACY_OPTIONS = {
  autocapture: {
    attribution: false,
    fileDownloads: false,
    formInteractions: false,
    pageViews: true,
    sessions: true,
    elementInteractions: false,
    frustrationInteractions: false,
    networkTracking: false,
    webVitals: false,
    performanceTracking: false,
    pageUrlEnrichment: false,
  },
  trackingOptions: { ipAddress: false },
  serverZone: "US" as const,
  fetchRemoteConfig: false,
  remoteConfig: { fetchRemoteConfig: false },
  enableDiagnostics: false,
};

/** Picks the client key: the build-time env key when set, otherwise the bundled public key. Never a secret key. */
export function pickAmplitudeApiKey(envKey: string | undefined, bundledKey: string): string | null {
  const apiKey = envKey || bundledKey;
  if (!apiKey || apiKey.length < 16) return null;
  return apiKey;
}
