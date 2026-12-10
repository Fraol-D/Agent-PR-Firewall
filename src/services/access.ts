import type { createAdminClient } from "@/lib/supabase/admin";

export type AdminClient = ReturnType<typeof createAdminClient>;

export interface RepositoryAccessRecord {
  github_installation_id: number | null;
  installation_id: string | null;
  connected_by_user_id: string;
}

export type RepositoryAccessResult =
  | { ok: true }
  | { ok: false; code: "forbidden" };

/**
 * Verifies that a user owns a repository and that its GitHub App installation
 * is active and linked to the same Veris user before issuing an installation token.
 */
export async function assertRepositoryAccess(
  admin: AdminClient,
  userId: string,
  repo: RepositoryAccessRecord,
): Promise<RepositoryAccessResult> {
  if (!userId || repo.connected_by_user_id !== userId) {
    return { ok: false, code: "forbidden" };
  }

  if (repo.github_installation_id == null) {
    return { ok: false, code: "forbidden" };
  }

  const { data: installation, error } = await admin
    .from("github_installations")
    .select("id, installation_id, connected_by_user_id, status")
    .eq("installation_id", repo.github_installation_id)
    .maybeSingle();

  if (error || !installation) {
    return { ok: false, code: "forbidden" };
  }

  if (installation.connected_by_user_id !== userId) {
    return { ok: false, code: "forbidden" };
  }

  if (installation.status !== "active") {
    return { ok: false, code: "forbidden" };
  }

  if (
    repo.installation_id != null &&
    repo.installation_id !== installation.id
  ) {
    return { ok: false, code: "forbidden" };
  }

  return { ok: true };
}
