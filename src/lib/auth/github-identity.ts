import type { User } from "@supabase/supabase-js";

function parseGitHubNumericId(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }

    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }

  return null;
}

/**
 * Returns the verified numeric GitHub user ID from the user's Supabase Auth
 * `identities` entry for provider `"github"`.
 *
 * Does not read `user.user_metadata` or the `public.users` table.
 */
export function getVerifiedGitHubUserId(user: User): number | null {
  const identities = user.identities;
  if (!Array.isArray(identities)) {
    return null;
  }

  for (const identity of identities) {
    if (identity.provider !== "github") {
      continue;
    }

    const candidates: unknown[] = [
      identity.id,
      identity.identity_data?.provider_id,
      identity.identity_data?.sub,
    ];

    for (const candidate of candidates) {
      const parsed = parseGitHubNumericId(candidate);
      if (parsed !== null) {
        return parsed;
      }
    }
  }

  return null;
}
