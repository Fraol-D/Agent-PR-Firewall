import { NextResponse, type NextRequest } from "next/server";

import { getVerifiedGitHubUserId } from "@/lib/auth/github-identity";
import { getAuthUser } from "@/lib/auth/session";
import { createAppOctokit } from "@/lib/github/app-auth";
import * as githubConfig from "@/lib/github/config";
import {
  createVerifyState,
  verifyInstallState,
} from "@/lib/github/install-state";
import { isAdminClientConfigured } from "@/lib/supabase/admin";
import { completeInstallationSetup } from "@/services/github-installations";

/**
 * GitHub App Setup URL target.
 * GitHub redirects here after install/update with installation_id.
 *
 * Configure in GitHub App settings:
 * Setup URL = {APP_URL}/api/github/setup
 * Redirect on update = checked (recommended)
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const installationIdRaw = searchParams.get("installation_id");
  const setupAction = searchParams.get("setup_action");
  const state = searchParams.get("state");

  const base =
    process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") ??
    new URL(request.url).origin;

  if (!githubConfig.isGitHubAppConfigured() || !isAdminClientConfigured()) {
    const missing = githubConfig.getGitHubAppMissingConfig().join(", ");
    console.error("GitHub setup blocked; missing config:", missing);
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=github_app_not_configured&missing=${encodeURIComponent(missing)}`,
    );
  }

  if (!installationIdRaw) {
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=missing_installation_id`,
    );
  }

  const installationId = Number(installationIdRaw);
  if (!Number.isFinite(installationId)) {
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=invalid_installation_id`,
    );
  }

  const sessionUser = await getAuthUser();
  if (!sessionUser) {
    return NextResponse.redirect(
      `${base}/login?next=/dashboard/repositories`,
    );
  }

  const stateResult = verifyInstallState(state);
  if (!stateResult.ok || stateResult.userId !== sessionUser.id) {
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=install_state_invalid`,
    );
  }

  const githubUserId = getVerifiedGitHubUserId(sessionUser);
  if (githubUserId === null) {
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=github_identity_missing`,
    );
  }

  let account: { id: number; type?: string } | null = null;
  try {
    const appOctokit = createAppOctokit();
    const { data: installation } = await appOctokit.rest.apps.getInstallation({
      installation_id: installationId,
    });
    if (installation.account) {
      account = {
        id: installation.account.id,
        type:
          "type" in installation.account
            ? String(installation.account.type)
            : undefined,
      };
    }
  } catch (err) {
    console.error("GitHub setup installation lookup failed:", err);
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=setup_failed&code=github_api`,
    );
  }

  if (!account) {
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=setup_failed&code=github_api`,
    );
  }

  if (account.type === "Organization") {
    const clientId =
      typeof githubConfig.getGitHubAppClientId === "function"
        ? githubConfig.getGitHubAppClientId()
        : null;
    const clientSecret =
      typeof githubConfig.getGitHubAppClientSecret === "function"
        ? githubConfig.getGitHubAppClientSecret()
        : null;

    if (clientId && clientSecret) {
      const verifyState = createVerifyState(sessionUser.id, installationId);
      const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
      authorizeUrl.searchParams.set("client_id", clientId);
      authorizeUrl.searchParams.set("state", verifyState);
      return NextResponse.redirect(authorizeUrl.toString());
    }

    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=org_install_requires_verification`,
    );
  }

  if (account.id !== githubUserId) {
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=installation_not_owned`,
    );
  }

  const result = await completeInstallationSetup({
    installationId,
    userId: sessionUser.id,
  });

  if (!result.ok) {
    console.error("GitHub setup failed:", result.code, result.error);
    const code = result.code ?? "unknown";
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=setup_failed&code=${encodeURIComponent(code)}`,
    );
  }

  return NextResponse.redirect(
    `${base}/dashboard/repositories?connected=1&repos=${result.data.repositoryCount}&action=${encodeURIComponent(setupAction ?? "install")}`,
  );
}
