import { NextResponse, type NextRequest } from "next/server";

import { getVerifiedGitHubUserId } from "@/lib/auth/github-identity";
import { getAuthUser } from "@/lib/auth/session";
import {
  getGitHubAppClientId,
  getGitHubAppClientSecret,
  getGitHubAppMissingConfig,
  isGitHubAppConfigured,
} from "@/lib/github/config";
import { verifyVerifyState } from "@/lib/github/install-state";
import { isAdminClientConfigured } from "@/lib/supabase/admin";
import { completeInstallationSetup } from "@/services/github-installations";

const GITHUB_FETCH_TIMEOUT_MS = 10_000;
const GITHUB_API_VERSION = "2022-11-28";
const INSTALLATIONS_PER_PAGE = 100;
const MAX_INSTALLATIONS_PAGES = 50;

/**
 * GitHub App user-authorization OAuth callback.
 * Verifies the signed-in user's GitHub identity and access to an organization
 * installation before linking it via completeInstallationSetup.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code")?.trim() || null;
  const state = searchParams.get("state");
  const oauthError = searchParams.get("error");

  const base =
    process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") ??
    new URL(request.url).origin;

  const sessionUser = await getAuthUser();
  if (!sessionUser) {
    return NextResponse.redirect(
      `${base}/login?next=/dashboard/repositories`,
    );
  }

  if (!isGitHubAppConfigured() || !isAdminClientConfigured()) {
    const missing = getGitHubAppMissingConfig().join(", ");
    console.error("GitHub callback blocked; missing config:", missing);
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=github_app_not_configured&missing=${encodeURIComponent(missing)}`,
    );
  }

  const clientId = getGitHubAppClientId();
  const clientSecret = getGitHubAppClientSecret();
  if (!clientId || !clientSecret) {
    console.error("GitHub callback blocked; OAuth client credentials missing");
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=oauth_exchange_failed`,
    );
  }

  const stateResult = verifyVerifyState(state);
  if (!stateResult.ok || stateResult.userId !== sessionUser.id) {
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=install_state_invalid`,
    );
  }

  if (oauthError || !code) {
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=oauth_exchange_failed`,
    );
  }

  const expectedGitHubUserId = getVerifiedGitHubUserId(sessionUser);
  if (expectedGitHubUserId === null) {
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=github_identity_missing`,
    );
  }

  let accessToken: string | null = null;
  try {
    const tokenResponse = await fetch(
      "https://github.com/login/oauth/access_token",
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code,
        }),
        signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
      },
    );

    if (!tokenResponse.ok) {
      console.error(
        "GitHub OAuth token exchange failed with status:",
        tokenResponse.status,
      );
      return NextResponse.redirect(
        `${base}/dashboard/repositories?error=oauth_exchange_failed`,
      );
    }

    const tokenBody = (await tokenResponse.json()) as {
      access_token?: unknown;
      error?: unknown;
    };

    if (
      typeof tokenBody?.access_token === "string" &&
      tokenBody.access_token.trim().length > 0
    ) {
      accessToken = tokenBody.access_token;
    } else {
      const errorCode =
        typeof tokenBody?.error === "string"
          ? tokenBody.error
          : "missing_access_token";
      console.error("GitHub OAuth token exchange error:", errorCode);
      return NextResponse.redirect(
        `${base}/dashboard/repositories?error=oauth_exchange_failed`,
      );
    }
  } catch (err) {
    console.error(
      "GitHub OAuth token exchange threw:",
      err instanceof Error ? err.name : "unknown",
    );
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=oauth_exchange_failed`,
    );
  }

  const githubApiHeaders = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${accessToken}`,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  };

  try {
    const userResponse = await fetch("https://api.github.com/user", {
      method: "GET",
      headers: githubApiHeaders,
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    });

    if (!userResponse.ok) {
      console.error(
        "GitHub /user lookup failed with status:",
        userResponse.status,
      );
      return NextResponse.redirect(
        `${base}/dashboard/repositories?error=oauth_exchange_failed`,
      );
    }

    const githubUser = (await userResponse.json()) as { id?: unknown };
    if (
      typeof githubUser?.id !== "number" ||
      !Number.isSafeInteger(githubUser.id) ||
      githubUser.id <= 0
    ) {
      console.error("GitHub /user response missing valid numeric id");
      return NextResponse.redirect(
        `${base}/dashboard/repositories?error=oauth_exchange_failed`,
      );
    }

    if (githubUser.id !== expectedGitHubUserId) {
      return NextResponse.redirect(
        `${base}/dashboard/repositories?error=github_identity_mismatch`,
      );
    }

    let ownsInstallation = false;
    let page = 1;

    while (page <= MAX_INSTALLATIONS_PAGES) {
      const installationsUrl =
        page === 1
          ? `https://api.github.com/user/installations?per_page=${INSTALLATIONS_PER_PAGE}`
          : `https://api.github.com/user/installations?per_page=${INSTALLATIONS_PER_PAGE}&page=${page}`;

      const installationsResponse = await fetch(installationsUrl, {
        method: "GET",
        headers: githubApiHeaders,
        signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
      });

      if (!installationsResponse.ok) {
        console.error(
          "GitHub /user/installations lookup failed with status:",
          installationsResponse.status,
        );
        return NextResponse.redirect(
          `${base}/dashboard/repositories?error=oauth_exchange_failed`,
        );
      }

      const installationsBody = (await installationsResponse.json()) as {
        installations?: Array<{ id?: unknown }>;
      };

      if (!Array.isArray(installationsBody?.installations)) {
        console.error(
          "GitHub /user/installations response missing installations array",
        );
        return NextResponse.redirect(
          `${base}/dashboard/repositories?error=oauth_exchange_failed`,
        );
      }

      const installations = installationsBody.installations;
      if (
        installations.some(
          (inst) =>
            typeof inst?.id === "number" &&
            inst.id === stateResult.installationId,
        )
      ) {
        ownsInstallation = true;
        break;
      }

      if (installations.length < INSTALLATIONS_PER_PAGE) {
        break;
      }

      page += 1;
    }

    if (!ownsInstallation) {
      return NextResponse.redirect(
        `${base}/dashboard/repositories?error=installation_not_owned`,
      );
    }
  } catch (err) {
    console.error(
      "GitHub OAuth user verification failed:",
      err instanceof Error ? err.name : "unknown",
    );
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=oauth_exchange_failed`,
    );
  }

  const result = await completeInstallationSetup({
    installationId: stateResult.installationId,
    userId: sessionUser.id,
  });

  if (!result.ok) {
    console.error("GitHub callback setup failed:", result.code, result.error);
    const resultCode = result.code ?? "unknown";
    return NextResponse.redirect(
      `${base}/dashboard/repositories?error=setup_failed&code=${encodeURIComponent(resultCode)}`,
    );
  }

  return NextResponse.redirect(
    `${base}/dashboard/repositories?connected=1&repos=${result.data.repositoryCount}`,
  );
}
