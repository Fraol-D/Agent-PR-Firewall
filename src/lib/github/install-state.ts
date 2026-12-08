import { createHmac, timingSafeEqual } from "crypto";

import { getGitHubWebhookSecret, getGitHubAppId } from "@/lib/github/config";

const MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
const VERIFY_STATE_PREFIX = "v1";

let hasWarnedFallbackSecret = false;

function getStateSecret(): string {
  const dedicatedSecret = process.env.GITHUB_APP_STATE_SECRET?.trim();
  if (dedicatedSecret) {
    return dedicatedSecret;
  }

  if (!hasWarnedFallbackSecret) {
    hasWarnedFallbackSecret = true;
    console.warn(
      "[github-install-state] GITHUB_APP_STATE_SECRET is not set; falling back to secondary secret.",
    );
  }

  return (
    getGitHubWebhookSecret() ||
    getGitHubAppId() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    "dev-only-install-state"
  );
}

/** Create a signed state value binding the install flow to a user. */
export function createInstallState(userId: string): string {
  const issuedAt = Date.now().toString();
  const payload = `${userId}.${issuedAt}`;
  const signature = createHmac("sha256", getStateSecret())
    .update(payload)
    .digest("hex");
  return Buffer.from(`${payload}.${signature}`).toString("base64url");
}

export function verifyInstallState(
  state: string | null,
): { ok: true; userId: string } | { ok: false; reason: string } {
  if (!state) {
    return { ok: false, reason: "missing_state" };
  }

  try {
    const decoded = Buffer.from(state, "base64url").toString("utf8");
    const parts = decoded.split(".");
    if (parts.length !== 3) {
      return { ok: false, reason: "invalid_state_format" };
    }

    const [userId, issuedAt, signature] = parts;
    if (!userId || !issuedAt || !signature) {
      return { ok: false, reason: "invalid_state_format" };
    }

    const payload = `${userId}.${issuedAt}`;
    const expected = createHmac("sha256", getStateSecret())
      .update(payload)
      .digest("hex");

    const sigBuf = Buffer.from(signature, "utf8");
    const expBuf = Buffer.from(expected, "utf8");
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, reason: "invalid_state_signature" };
    }

    const age = Date.now() - Number(issuedAt);
    if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_MS) {
      return { ok: false, reason: "state_expired" };
    }

    return { ok: true, userId };
  } catch {
    return { ok: false, reason: "invalid_state" };
  }
}

/** Create a signed state value binding an OAuth verification flow to a user and installation. */
export function createVerifyState(
  userId: string,
  installationId: number,
): string {
  const issuedAt = Date.now().toString();
  const payload = `${VERIFY_STATE_PREFIX}.${userId}.${installationId}.${issuedAt}`;
  const signature = createHmac("sha256", getStateSecret())
    .update(payload)
    .digest("hex");
  return Buffer.from(`${payload}.${signature}`).toString("base64url");
}

export function verifyVerifyState(
  state: string | null,
):
  | { ok: true; userId: string; installationId: number }
  | { ok: false; reason: string } {
  if (!state) {
    return { ok: false, reason: "missing_state" };
  }

  try {
    const decoded = Buffer.from(state, "base64url").toString("utf8");
    const parts = decoded.split(".");
    if (parts.length !== 5) {
      return { ok: false, reason: "invalid_state_format" };
    }

    const [prefix, userId, installationIdRaw, issuedAt, signature] = parts;
    if (
      prefix !== VERIFY_STATE_PREFIX ||
      !userId ||
      !installationIdRaw ||
      !issuedAt ||
      !signature
    ) {
      return { ok: false, reason: "invalid_state_format" };
    }

    const payload = `${prefix}.${userId}.${installationIdRaw}.${issuedAt}`;
    const expected = createHmac("sha256", getStateSecret())
      .update(payload)
      .digest("hex");

    const sigBuf = Buffer.from(signature, "utf8");
    const expBuf = Buffer.from(expected, "utf8");
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, reason: "invalid_state_signature" };
    }

    if (!/^\d+$/.test(installationIdRaw)) {
      return { ok: false, reason: "invalid_installation_id" };
    }

    const installationId = Number(installationIdRaw);
    if (!Number.isSafeInteger(installationId) || installationId <= 0) {
      return { ok: false, reason: "invalid_installation_id" };
    }

    const age = Date.now() - Number(issuedAt);
    if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_MS) {
      return { ok: false, reason: "state_expired" };
    }

    return { ok: true, userId, installationId };
  } catch {
    return { ok: false, reason: "invalid_state" };
  }
}
