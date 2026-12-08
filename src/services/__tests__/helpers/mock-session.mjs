/**
 * Session stand-in for "@/lib/auth/session" in tenant-isolation tests.
 *
 * Returns a Supabase-shaped auth user including verified GitHub identity data
 * derived from the seeded user's immutable `github_user_id` so routes using
 * `getVerifiedGitHubUserId()` exercise real identity verification.
 */
import { db, session } from "./fake-tenant-db.mjs";

export async function getAuthUser() {
  if (!session.userId) return null;
  const user = db.users.find((x) => x.id === session.userId);
  if (!user) return { id: session.userId, identities: [] };
  if (user._auth) return user._auth;

  const githubId =
    user.github_user_id != null ? String(user.github_user_id) : null;

  return {
    id: user.id,
    identities: githubId
      ? [
          {
            id: githubId,
            provider: "github",
            identity_data: {
              provider_id: githubId,
              sub: githubId,
              user_name: user.username,
            },
          },
        ]
      : [],
  };
}

export async function getCurrentUserProfile() {
  const user = db.users.find((x) => x.id === session.userId);
  if (!user) return null;
  return {
    id: user.id,
    githubUserId: user.github_user_id,
    username: user.username,
    displayName: user.display_name ?? null,
    avatarUrl: user.avatar_url ?? null,
    email: user.email ?? null,
    createdAt: user.created_at ?? new Date().toISOString(),
    updatedAt: user.updated_at ?? new Date().toISOString(),
  };
}

export async function requireUser() {
  const user = await getAuthUser();
  if (!user) throw new Error("Unauthorized");
  return user;
}
