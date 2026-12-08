import { NextResponse } from "next/server";

import { getAuthUser } from "@/lib/auth/session";
import {
  getGitHubAppMissingConfig,
  isGitHubAppConfigured,
} from "@/lib/github/config";
import { isAdminClientConfigured } from "@/lib/supabase/admin";
import { syncInstallationsForUser } from "@/services/github-installations";

/**
 * POST /api/github/sync
 * Refreshes repositories for GitHub App installations already linked to the
 * signed-in user.
 */
export async function POST() {
  const user = await getAuthUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!isGitHubAppConfigured() || !isAdminClientConfigured()) {
    return NextResponse.json(
      {
        error: "GitHub App or Supabase service role is not configured",
        missing: getGitHubAppMissingConfig(),
      },
      { status: 503 },
    );
  }

  const result = await syncInstallationsForUser({
    userId: user.id,
  });

  if (!result.ok) {
    const status = result.code === "no_owned_installations" ? 404 : 400;
    return NextResponse.json(
      { error: result.error, code: result.code },
      { status },
    );
  }

  return NextResponse.json({
    ok: true,
    ...result.data,
  });
}
