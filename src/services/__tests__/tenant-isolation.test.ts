/**
 * Two-user tenant-isolation regression suite.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/services/__tests__/tenant-isolation.test.ts
 *
 * Exercises the real route handlers and service layer with an in-memory
 * Supabase stand-in modeling post-migration-007 RLS (read-only authenticated
 * clients; all non-admin writes rejected) and a fake GitHub App Octokit.
 */

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { ServiceResult } from "@/types/domain";
import { gh, resetGitHub } from "./helpers/fake-github.mjs";
import { db, makeClient, resetDb, session } from "./helpers/fake-tenant-db.mjs";

const helpersDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "helpers",
);

const mocks: Record<string, string> = {
  "@/lib/supabase/admin": "fake-tenant-db.mjs",
  "@/lib/supabase/server": "fake-tenant-db.mjs",
  "@/lib/github/app-auth": "fake-github.mjs",
  "@/lib/auth/session": "mock-session.mjs",
  "@/lib/github/config": "fake-github.mjs",
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") {
      return nextResolve("next/server.js", context);
    }
    const file = mocks[specifier];
    if (file) {
      return {
        url: pathToFileURL(path.join(helpersDir, file)).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const USER_A = "aaaaaaaa-0000-4000-8000-00000000000a"; // GitHub Fraol-D (id 1001)
const USER_B = "bbbbbbbb-0000-4000-8000-00000000000b"; // GitHub kungfunotpanda (id 2002)

interface LoadedModules {
  completeInstallationSetup: typeof import("@/services/github-installations").completeInstallationSetup;
  listUserRepositories: typeof import("@/services/repositories").listUserRepositories;
  listUserPullRequests: typeof import("@/services/pull-requests").listUserPullRequests;
  getUserPullRequestById: typeof import("@/services/pull-requests").getUserPullRequestById;
  syncPullRequestsForUser: typeof import("@/services/pull-requests").syncPullRequestsForUser;
  getAnalysisDetail: typeof import("@/services/analyses").getAnalysisDetail;
  createInstallState: typeof import("@/lib/github/install-state").createInstallState;
  syncRoutePost: typeof import("@/app/api/github/sync/route").POST;
  setupRouteGet: typeof import("@/app/api/github/setup/route").GET;
  syncPrRoutePost: typeof import("@/app/api/github/sync-pull-requests/route").POST;
}

let modulesPromise: Promise<LoadedModules> | null = null;

function loadModules(): Promise<LoadedModules> {
  modulesPromise ??= Promise.all([
    import("@/services/github-installations"),
    import("@/services/repositories"),
    import("@/services/pull-requests"),
    import("@/services/analyses"),
    import("@/lib/github/install-state"),
    import("@/app/api/github/sync/route"),
    import("@/app/api/github/setup/route"),
    import("@/app/api/github/sync-pull-requests/route"),
  ]).then(
    ([
      installations,
      repositories,
      pullRequests,
      analyses,
      installState,
      syncRoute,
      setupRoute,
      syncPrRoute,
    ]) => ({
      completeInstallationSetup: installations.completeInstallationSetup,
      listUserRepositories: repositories.listUserRepositories,
      listUserPullRequests: pullRequests.listUserPullRequests,
      getUserPullRequestById: pullRequests.getUserPullRequestById,
      syncPullRequestsForUser: pullRequests.syncPullRequestsForUser,
      getAnalysisDetail: analyses.getAnalysisDetail,
      createInstallState: installState.createInstallState,
      syncRoutePost: syncRoute.POST,
      setupRouteGet: setupRoute.GET,
      syncPrRoutePost: syncPrRoute.POST,
    }),
  );
  return modulesPromise;
}

function unwrapOk<T>(result: ServiceResult<T>): T {
  if (!result.ok) {
    assert.fail(
      `Expected ok result, got error (${result.code ?? "unknown"}): ${result.error}`,
    );
  }
  return result.data;
}

function makeFakePr(id: number, number: number, title: string, login: string) {
  return {
    id,
    number,
    title,
    body: "",
    state: "open",
    draft: false,
    html_url: `https://github.com/x/pull/${number}`,
    created_at: "2026-07-31T00:00:00Z",
    updated_at: `2026-07-31T00:0${number}:00Z`,
    closed_at: null,
    merged_at: null,
    user: { login, avatar_url: null },
    head: { ref: "feature", sha: `sha-${id}` },
    base: { ref: "main" },
  };
}

function resetFixtures() {
  resetDb();
  resetGitHub();

  db.users.push(
    { id: USER_A, github_user_id: 1001, username: "Fraol-D" },
    { id: USER_B, github_user_id: 2002, username: "kungfunotpanda" },
  );

  gh.installations = [
    {
      id: 501,
      account: { login: "Fraol-D", id: 1001, type: "User" },
      suspended_at: null,
    },
    {
      id: 502,
      account: { login: "mergeta", id: 3003, type: "Organization" },
      suspended_at: null,
    },
  ];

  gh.repos = {
    501: [
      {
        id: 9001,
        name: "Agent-PR-Firewall",
        full_name: "Fraol-D/Agent-PR-Firewall",
        private: false,
        default_branch: "main",
        html_url: "https://github.com/Fraol-D/Agent-PR-Firewall",
      },
    ],
    502: [
      {
        id: 9002,
        name: "backend",
        full_name: "mergeta/backend",
        private: true,
        default_branch: "main",
        html_url: "https://github.com/mergeta/backend",
      },
    ],
  };

  gh.prs = {
    "Fraol-D/Agent-PR-Firewall": [
      makeFakePr(81, 8, "Demo PR for video recording", "Fraol-D"),
      makeFakePr(82, 7, "test: refactor API handling", "Fraol-D"),
      makeFakePr(83, 6, "test: update dependencies", "Fraol-D"),
      makeFakePr(
        84,
        2,
        "Implement Stage 1 GitHub App integration and PR ingestion.",
        "Fraol-D",
      ),
    ],
    "mergeta/backend": [
      makeFakePr(91, 1, "PRIVATE: payments refactor", "Fraol-D"),
    ],
  };
}

async function onboardUserA(mods: LoadedModules) {
  session.userId = USER_A;
  for (const installationId of [501, 502]) {
    unwrapOk(
      await mods.completeInstallationSetup({
        installationId,
        userId: USER_A,
      }),
    );
  }
  const prSync = unwrapOk(
    await mods.syncPullRequestsForUser({ userId: USER_A, state: "all" }),
  );
  assert.equal(prSync.repositoryCount, 2);
  assert.equal(prSync.pullRequestCount, 5);
}

describe("two-user tenant isolation", () => {
  test("1. B POST /api/github/sync returns 404 no_owned_installations and preserves A's ownership and data", async () => {
    const mods = await loadModules();
    resetFixtures();
    await onboardUserA(mods);

    session.userId = USER_B;
    const syncRes = await mods.syncRoutePost();
    const syncBody = (await syncRes.json()) as {
      error?: string;
      code?: string;
    };

    assert.equal(syncRes.status, 404);
    assert.equal(syncBody.code, "no_owned_installations");

    const bRepos = unwrapOk(await mods.listUserRepositories(USER_B));
    const bPrs = unwrapOk(await mods.listUserPullRequests(USER_B));
    assert.equal(bRepos.length, 0);
    assert.equal(bPrs.length, 0);

    session.userId = USER_A;
    const aRepos = unwrapOk(await mods.listUserRepositories(USER_A));
    const aPrs = unwrapOk(await mods.listUserPullRequests(USER_A));
    assert.equal(aRepos.length, 2);
    assert.equal(aPrs.length, 5);

    assert.equal(db.github_installations.length, 2);
    for (const inst of db.github_installations) {
      assert.equal(inst.connected_by_user_id, USER_A);
    }
    assert.equal(db.repositories.length, 2);
    for (const repo of db.repositories) {
      assert.equal(repo.connected_by_user_id, USER_A);
    }
  });

  test("2. B GET /api/github/setup?installation_id=502 redirects with error= (without and with valid state for B) and A keeps 502", async () => {
    const mods = await loadModules();
    resetFixtures();
    await onboardUserA(mods);

    session.userId = USER_B;

    // Without state
    const resWithoutState = await mods.setupRouteGet(
      new Request(
        "https://veris.example/api/github/setup?installation_id=502&setup_action=install",
      ) as never,
    );
    assert.ok(resWithoutState.status >= 300 && resWithoutState.status < 400);
    const locationWithoutState = resWithoutState.headers.get("location") ?? "";
    assert.match(locationWithoutState, /[?&]error=/);
    assert.equal(
      db.github_installations.find((i) => i.installation_id === 502)
        ?.connected_by_user_id,
      USER_A,
    );

    // With a valid signed state belonging to B
    const validStateForB = mods.createInstallState(USER_B);
    const resWithState = await mods.setupRouteGet(
      new Request(
        `https://veris.example/api/github/setup?installation_id=502&setup_action=install&state=${encodeURIComponent(validStateForB)}`,
      ) as never,
    );
    assert.ok(resWithState.status >= 300 && resWithState.status < 400);
    const locationWithState = resWithState.headers.get("location") ?? "";
    assert.match(locationWithState, /[?&]error=/);
    assert.equal(
      locationWithState.includes("error=install_state_invalid"),
      false,
    );
    assert.equal(
      locationWithState.includes("error=github_identity_missing"),
      false,
    );

    // Ownership of 502 and B's visibility remain unchanged
    assert.equal(
      db.github_installations.find((i) => i.installation_id === 502)
        ?.connected_by_user_id,
      USER_A,
    );
    assert.equal(
      db.repositories.find((r) => r.full_name === "mergeta/backend")
        ?.connected_by_user_id,
      USER_A,
    );
    const bRepos = unwrapOk(await mods.listUserRepositories(USER_B));
    assert.equal(bRepos.length, 0);

    // Personal installation 501 is also rejected even with valid state for B
    const resPersonal = await mods.setupRouteGet(
      new Request(
        `https://veris.example/api/github/setup?installation_id=501&setup_action=install&state=${encodeURIComponent(validStateForB)}`,
      ) as never,
    );
    assert.ok(resPersonal.status >= 300 && resPersonal.status < 400);
    const locationPersonal = resPersonal.headers.get("location") ?? "";
    assert.match(locationPersonal, /[?&]error=installation_not_owned/);
    assert.equal(
      db.github_installations.find((i) => i.installation_id === 501)
        ?.connected_by_user_id,
      USER_A,
    );
  });

  test("3. B anon insert into repositories fails with a permission error and POST /api/github/sync-pull-requests imports nothing for B", async () => {
    const mods = await loadModules();
    resetFixtures();
    await onboardUserA(mods);

    session.userId = USER_B;
    const anon = makeClient(true);
    const insertResult = await anon
      .from("repositories")
      .insert({
        github_repository_id: 424242,
        owner: "mergeta",
        name: "backend",
        full_name: "mergeta/backend",
        default_branch: "main",
        connected_by_user_id: USER_B,
        github_installation_id: 502,
        private: true,
        connection_status: "connected",
        is_active: true,
      })
      .select("*")
      .single();

    assert.ok(insertResult.error, "expected non-admin insert to fail");
    assert.equal(insertResult.data, null);
    assert.equal(
      db.repositories.some((r) => r.connected_by_user_id === USER_B),
      false,
    );

    const prRes = await mods.syncPrRoutePost(
      new Request("https://veris.example/api/github/sync-pull-requests", {
        method: "POST",
        body: "{}",
      }) as never,
    );
    const prBody = (await prRes.json()) as {
      ok?: boolean;
      code?: string;
      pullRequestCount?: number;
    };

    assert.equal(prRes.status, 400);
    assert.equal(prBody.code, "no_repos");
    assert.equal(prBody.pullRequestCount, undefined);

    const bPrs = unwrapOk(await mods.listUserPullRequests(USER_B));
    assert.equal(bPrs.length, 0);
  });

  test("3b. a forged repositories row already present for B (e.g. inserted before migration 007) still cannot use A's installation token", async () => {
    const mods = await loadModules();
    resetFixtures();
    await onboardUserA(mods);

    const installation502 = db.github_installations.find(
      (i) => i.installation_id === 502,
    );
    assert.ok(installation502, "expected A's installation 502 row");

    db.repositories.push({
      id: "repo-forged-b",
      github_repository_id: 424243,
      owner: "mergeta",
      name: "backend",
      full_name: "mergeta/backend",
      default_branch: "main",
      connected_by_user_id: USER_B,
      github_installation_id: 502,
      installation_id: installation502.id ?? null,
      private: true,
      connection_status: "connected",
      is_active: true,
    });

    assert.ok(
      gh.pullsListCalls.some((call) => call.installationId === 502),
      "expected pulls.list call log to record A's sync for installation 502",
    );
    const pullsListCallsBeforeB = gh.pullsListCalls.length;

    session.userId = USER_B;
    const prRes = await mods.syncPrRoutePost(
      new Request("https://veris.example/api/github/sync-pull-requests", {
        method: "POST",
        body: "{}",
      }) as never,
    );
    const prBody = (await prRes.json()) as {
      pullRequestCount?: number;
    };
    assert.equal(prBody.pullRequestCount ?? 0, 0);

    assert.equal(
      db.pull_requests.some((pr) => pr.repository_id === "repo-forged-b"),
      false,
    );

    const bPrs = unwrapOk(await mods.listUserPullRequests(USER_B));
    assert.equal(bPrs.length, 0);

    const pullsListCallsForB = gh.pullsListCalls.slice(pullsListCallsBeforeB);
    assert.equal(
      pullsListCallsForB.some((call) => call.installationId === 502),
      false,
    );
    assert.equal(pullsListCallsForB.length, 0);
  });

  test("4. B anon update users.username='Fraol-D' fails with a permission error and B sync still finds nothing", async () => {
    const mods = await loadModules();
    resetFixtures();
    await onboardUserA(mods);

    session.userId = USER_B;
    const anon = makeClient(true);
    const updateResult = await anon
      .from("users")
      .update({ username: "Fraol-D" })
      .eq("id", USER_B)
      .select("*");

    assert.ok(updateResult.error, "expected non-admin update to fail");
    assert.equal(updateResult.data, null);
    assert.equal(
      db.users.find((u) => u.id === USER_B)?.username,
      "kungfunotpanda",
    );

    // Non-admin delete is also denied under post-migration-007 RLS
    const deleteResult = await anon
      .from("repositories")
      .delete()
      .eq("connected_by_user_id", USER_A);
    assert.ok(deleteResult.error, "expected non-admin delete to fail");
    assert.equal(db.repositories.length, 2);

    const syncRes = await mods.syncRoutePost();
    const syncBody = (await syncRes.json()) as { code?: string };
    assert.equal(syncRes.status, 404);
    assert.equal(syncBody.code, "no_owned_installations");

    const bRepos = unwrapOk(await mods.listUserRepositories(USER_B));
    const bPrs = unwrapOk(await mods.listUserPullRequests(USER_B));
    assert.equal(bRepos.length, 0);
    assert.equal(bPrs.length, 0);
  });

  test("5. getAnalysisDetail(B, <A's analysis id>) returns data null and getUserPullRequestById(B, <A's PR id>) returns null", async () => {
    const mods = await loadModules();
    resetFixtures();
    await onboardUserA(mods);

    session.userId = USER_A;
    const aPrs = unwrapOk(await mods.listUserPullRequests(USER_A));
    const privatePr = aPrs.find(
      (pr) => pr.repositoryFullName === "mergeta/backend",
    );
    assert.ok(privatePr, "expected A's private PR to be ingested");

    const analysisId = "cccccccc-0000-4000-8000-000000000001";
    const admin = makeClient(false);
    const seededAnalysis = await admin
      .from("analyses")
      .insert({
        id: analysisId,
        pull_request_id: privatePr.id,
        analysis_version: 1,
        status: "completed",
        head_sha: privatePr.headSha,
        overall_status: "review_recommended",
        error_message: null,
        files_changed: 1,
        lines_added: 10,
        lines_deleted: 2,
        provider: "openrouter",
        model: "test-model",
        deterministic_result: null,
        context_stats: null,
        duration_ms: 42,
        risk_score: 12,
        risk_classification: "LOW",
        scope_score: 90,
        scope_classification: "HIGH_COMPLIANCE",
        impact_classification: null,
        final_decision: "LOW",
        summary: "Private analysis belonging to A",
        started_at: "2026-07-31T00:05:00.000Z",
        completed_at: "2026-07-31T00:05:01.000Z",
        created_at: "2026-07-31T00:05:00.000Z",
      })
      .select("*")
      .single();
    assert.equal(seededAnalysis.error, null);

    // Sanity check: A can read both their own analysis and PR
    const aAnalysis = unwrapOk(
      await mods.getAnalysisDetail(USER_A, analysisId, privatePr.headSha),
    );
    assert.ok(aAnalysis);
    assert.equal(aAnalysis.id, analysisId);

    const aPrDetail = unwrapOk(
      await mods.getUserPullRequestById(USER_A, privatePr.id),
    );
    assert.ok(aPrDetail);
    assert.equal(aPrDetail.id, privatePr.id);

    // User B cannot read A's analysis or A's PR
    session.userId = USER_B;
    const bAnalysisResult = await mods.getAnalysisDetail(
      USER_B,
      analysisId,
      privatePr.headSha,
    );
    assert.equal(bAnalysisResult.ok, true);
    assert.equal(unwrapOk(bAnalysisResult), null);

    const bPrResult = await mods.getUserPullRequestById(USER_B, privatePr.id);
    assert.equal(bPrResult.ok, true);
    assert.equal(unwrapOk(bPrResult), null);
  });
});
