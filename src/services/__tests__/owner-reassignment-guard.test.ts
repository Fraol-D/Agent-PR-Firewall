/**
 * Ownership reassignment guard tests for installations and repositories.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/services/__tests__/owner-reassignment-guard.test.ts
 */

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  getMutations,
  getStore,
  resetStore,
} from "./helpers/fake-supabase.mjs";
import {
  resetFakeGitHub,
  setFakeInstallation,
} from "./helpers/mock-github-app-auth.mjs";

const helpersDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "helpers");
const mocks: Record<string, string> = {
  "@/lib/supabase/server": "mock-supabase-server.mjs",
  "@/lib/supabase/admin": "mock-supabase-admin.mjs",
  "@/lib/github/app-auth": "mock-github-app-auth.mjs",
};

registerHooks({
  resolve(specifier, context, nextResolve) {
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

const USER_A = "user-a";
const USER_B = "user-b";
const INSTALLATION_ID = 501;
const REPOSITORY_ID = 9001;

type UpsertInstallationAdmin =
  typeof import("@/services/github-installations").upsertInstallationAdmin;
type CompleteInstallationSetup =
  typeof import("@/services/github-installations").completeInstallationSetup;
type UpsertRepositoryAdmin =
  typeof import("@/services/repositories").upsertRepositoryAdmin;

let upsertInstallationAdmin: UpsertInstallationAdmin;
let completeInstallationSetup: CompleteInstallationSetup;
let upsertRepositoryAdmin: UpsertRepositoryAdmin;
let servicesPromise: Promise<void> | null = null;

function loadServices(): Promise<void> {
  servicesPromise ??= Promise.all([
    import("@/services/github-installations"),
    import("@/services/repositories"),
  ]).then(([installations, repositories]) => {
    upsertInstallationAdmin = installations.upsertInstallationAdmin;
    completeInstallationSetup = installations.completeInstallationSetup;
    upsertRepositoryAdmin = repositories.upsertRepositoryAdmin;
  });
  return servicesPromise;
}

interface OwnershipTables {
  github_installations: Array<Record<string, unknown>>;
  repositories: Array<Record<string, unknown>>;
}

function ownershipStore(): OwnershipTables {
  return getStore() as unknown as OwnershipTables;
}

function seedOwnedInstallationAndRepo() {
  resetStore();
  resetFakeGitHub();

  const store = ownershipStore();
  store.github_installations.push({
    id: "inst-501",
    installation_id: INSTALLATION_ID,
    account_login: "acme",
    account_type: "Organization",
    account_id: 42,
    status: "active",
    target_type: "Organization",
    target_login: "acme",
    suspended_at: null,
    connected_by_user_id: USER_A,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  });

  store.repositories.push({
    id: "repo-9001",
    github_repository_id: REPOSITORY_ID,
    owner: "acme",
    name: "veris",
    full_name: "acme/veris",
    default_branch: "main",
    installation_id: "inst-501",
    github_installation_id: INSTALLATION_ID,
    connected_by_user_id: USER_A,
    is_active: true,
    connection_status: "connected",
    connection_error: null,
    last_synced_at: "2026-01-01T00:00:00.000Z",
    html_url: "https://github.com/acme/veris",
    private: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  });

  setFakeInstallation(
    INSTALLATION_ID,
    {
      id: INSTALLATION_ID,
      account: {
        id: 42,
        login: "acme",
        type: "Organization",
      },
      suspended_at: null,
    },
    [
      {
        id: REPOSITORY_ID,
        name: "veris",
        full_name: "acme/veris",
        private: true,
        default_branch: "main",
        html_url: "https://github.com/acme/veris",
      },
    ],
  );
}

describe("owner reassignment guard", () => {
  test("completeInstallationSetup returns owned_by_other_user and preserves owners when another user claims installation 501", async () => {
    await loadServices();
    seedOwnedInstallationAndRepo();

    const result = await completeInstallationSetup({
      installationId: INSTALLATION_ID,
      userId: USER_B,
    });

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "owned_by_other_user");
      assert.equal(result.error, "Installation is linked to another account");
    }

    assert.equal(getMutations().length, 0);

    const store = ownershipStore();
    assert.equal(store.github_installations[0]?.connected_by_user_id, USER_A);
    assert.equal(store.repositories[0]?.connected_by_user_id, USER_A);
  });

  test("completeInstallationSetup skips and counts repositories owned by another user", async () => {
    await loadServices();
    seedOwnedInstallationAndRepo();

    const secondInstallationId = 502;
    setFakeInstallation(
      secondInstallationId,
      {
        id: secondInstallationId,
        account: {
          id: 99,
          login: "beta-org",
          type: "Organization",
        },
        suspended_at: null,
      },
      [
        {
          id: REPOSITORY_ID,
          name: "veris",
          full_name: "acme/veris",
          private: true,
          default_branch: "main",
          html_url: "https://github.com/acme/veris",
        },
        {
          id: 9002,
          name: "beta-app",
          full_name: "beta-org/beta-app",
          private: false,
          default_branch: "main",
          html_url: "https://github.com/beta-org/beta-app",
        },
      ],
    );

    const result = await completeInstallationSetup({
      installationId: secondInstallationId,
      userId: USER_B,
    });

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.installation.installationId, secondInstallationId);
      assert.equal(result.data.installation.connectedByUserId, USER_B);
      assert.equal(result.data.repositoryCount, 1);
      assert.equal(result.data.skippedOwnedByOtherUserCount, 1);
    }

    const store = ownershipStore();
    const repo9001 = store.repositories.find(
      (repo) => repo.github_repository_id === REPOSITORY_ID,
    );
    const repo9002 = store.repositories.find(
      (repo) => repo.github_repository_id === 9002,
    );
    assert.equal(repo9001?.connected_by_user_id, USER_A);
    assert.equal(repo9002?.connected_by_user_id, USER_B);
  });

  test("upsertRepositoryAdmin rejects reassigning repo 9001 to another user without allowOwnerTransfer", async () => {
    await loadServices();
    seedOwnedInstallationAndRepo();

    const result = await upsertRepositoryAdmin({
      githubRepositoryId: REPOSITORY_ID,
      owner: "acme",
      name: "veris",
      fullName: "acme/veris",
      defaultBranch: "develop",
      installationDbId: "inst-501",
      githubInstallationId: INSTALLATION_ID,
      connectedByUserId: USER_B,
    });

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "owned_by_other_user");
    }

    assert.equal(getMutations().length, 0);

    const storedRepo = ownershipStore().repositories[0];
    assert.equal(storedRepo?.connected_by_user_id, USER_A);
    assert.equal(storedRepo?.default_branch, "main");
  });

  test("upsertInstallationAdmin with connectedByUserId undefined preserves existing owner A", async () => {
    await loadServices();
    seedOwnedInstallationAndRepo();

    const result = await upsertInstallationAdmin({
      installationId: INSTALLATION_ID,
      accountLogin: "acme-renamed",
      accountType: "Organization",
      accountId: 42,
      connectedByUserId: undefined,
    });

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.connectedByUserId, USER_A);
      assert.equal(result.data.accountLogin, "acme-renamed");
    }

    const storedInstallation = ownershipStore().github_installations[0];
    assert.equal(storedInstallation?.connected_by_user_id, USER_A);
    assert.equal(storedInstallation?.account_login, "acme-renamed");
  });

  test("upsertRepositoryAdmin with connectedByUserId undefined preserves existing owner A", async () => {
    await loadServices();
    seedOwnedInstallationAndRepo();

    const result = await upsertRepositoryAdmin({
      githubRepositoryId: REPOSITORY_ID,
      owner: "acme",
      name: "veris",
      fullName: "acme/veris",
      defaultBranch: "release",
      installationDbId: "inst-501",
      githubInstallationId: INSTALLATION_ID,
      connectedByUserId: undefined,
    });

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.connectedByUserId, USER_A);
      assert.equal(result.data.defaultBranch, "release");
    }

    const storedRepo = ownershipStore().repositories[0];
    assert.equal(storedRepo?.connected_by_user_id, USER_A);
    assert.equal(storedRepo?.default_branch, "release");
  });

  test("explicit allowOwnerTransfer permits transferring installation and repository ownership", async () => {
    await loadServices();
    seedOwnedInstallationAndRepo();

    const installationResult = await upsertInstallationAdmin({
      installationId: INSTALLATION_ID,
      accountLogin: "acme",
      accountType: "Organization",
      accountId: 42,
      connectedByUserId: USER_B,
      allowOwnerTransfer: true,
    });

    assert.equal(installationResult.ok, true);
    if (installationResult.ok) {
      assert.equal(installationResult.data.connectedByUserId, USER_B);
    }

    const repoResult = await upsertRepositoryAdmin({
      githubRepositoryId: REPOSITORY_ID,
      owner: "acme",
      name: "veris",
      fullName: "acme/veris",
      installationDbId: "inst-501",
      githubInstallationId: INSTALLATION_ID,
      connectedByUserId: USER_B,
      allowOwnerTransfer: true,
    });

    assert.equal(repoResult.ok, true);
    if (repoResult.ok) {
      assert.equal(repoResult.data.connectedByUserId, USER_B);
    }

    const store = ownershipStore();
    assert.equal(store.github_installations[0]?.connected_by_user_id, USER_B);
    assert.equal(store.repositories[0]?.connected_by_user_id, USER_B);
  });
});
