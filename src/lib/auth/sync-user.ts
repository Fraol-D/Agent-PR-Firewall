import type { User } from "@supabase/supabase-js";

import { createAdminClient } from "@/lib/supabase/admin";

function parseGitHubUserId(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }

  const normalized = typeof value === "string" ? value.trim() : value;
  if (normalized === "") {
    return null;
  }

  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Upserts application user profile from Supabase Auth + GitHub identity.
 * Called after successful OAuth callback. Uses the service-role client because
 * direct authenticated writes to public.users are disallowed.
 */
export async function syncUserFromAuth(user: User): Promise<void> {
  const meta = user.user_metadata ?? {};
  const identities = user.identities ?? [];
  const githubIdentity = identities.find((i) => i.provider === "github");
  const identityData = githubIdentity?.identity_data ?? {};

  const githubUserId =
    parseGitHubUserId(githubIdentity?.id) ??
    parseGitHubUserId(identityData.provider_id);

  if (githubUserId === null) {
    console.warn("Could not resolve GitHub user id for", user.id);
    return;
  }

  const username =
    (identityData.user_name as string | undefined) ??
    (identityData.preferred_username as string | undefined) ??
    (meta.user_name as string | undefined) ??
    (meta.preferred_username as string | undefined) ??
    user.email?.split("@")[0] ??
    `user-${user.id.slice(0, 8)}`;

  const supabase = createAdminClient();

  const { error } = await supabase.from("users").upsert(
    {
      id: user.id,
      github_user_id: githubUserId,
      username,
      display_name: (meta.full_name as string | undefined) ?? null,
      avatar_url: (meta.avatar_url as string | undefined) ?? null,
      email: user.email ?? null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "id" },
  );

  if (error) {
    console.error("Failed to sync user profile:", error.message);
  }
}
