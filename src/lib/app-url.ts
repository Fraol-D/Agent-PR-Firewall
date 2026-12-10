const LOCAL_FALLBACK_URL = "http://localhost:3000";

let hasLoggedMissingProductionUrl = false;

function normalizeUrl(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }

  const stripped = trimmed.replace(/\/+$/, "");
  return stripped || null;
}

/**
 * Resolves the public base URL of the application without a trailing slash.
 *
 * Resolution order:
 * 1. `NEXT_PUBLIC_APP_URL` (trimmed, trailing slash stripped)
 * 2. Vercel preview deployment (`VERCEL_ENV === "preview"` && `VERCEL_URL`)
 * 3. Production (`VERCEL_ENV === "production"` || `NODE_ENV === "production"`):
 *    logs once via `console.error`, returns `requestOrigin` if provided,
 *    otherwise throws so production never silently falls back to localhost.
 * 4. Local development/test fallback (`http://localhost:3000`).
 */
export function getAppUrl(requestOrigin?: string): string {
  const configured = normalizeUrl(process.env.NEXT_PUBLIC_APP_URL);
  if (configured) {
    return configured;
  }

  const vercelUrl = normalizeUrl(process.env.VERCEL_URL);
  if (process.env.VERCEL_ENV === "preview" && vercelUrl) {
    return vercelUrl.startsWith("http://") || vercelUrl.startsWith("https://")
      ? vercelUrl
      : `https://${vercelUrl}`;
  }

  const isProduction =
    process.env.VERCEL_ENV === "production" ||
    process.env.NODE_ENV === "production";

  if (isProduction) {
    if (!hasLoggedMissingProductionUrl) {
      hasLoggedMissingProductionUrl = true;
      console.error("NEXT_PUBLIC_APP_URL is not set");
    }

    const origin = normalizeUrl(requestOrigin);
    if (origin) {
      return origin;
    }

    throw new Error("NEXT_PUBLIC_APP_URL is required in production");
  }

  return LOCAL_FALLBACK_URL;
}
