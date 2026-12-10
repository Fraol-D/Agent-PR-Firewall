/**
 * Multi-tenant isolation tests for syncInstallationsForUser and
 * refreshOwnedInstallation.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/services/__tests__/sync-installations-isolation.test.ts
 */

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { getSyncStore, resetSyncStore } from "./helpers/fake-sync-supabase.mjs";
import {
  getListInstallationsCallCount,
  resetFakeGitHub,
  setFakeInstallation,
} from "./helpers/mock-github-app-auth.mjs";

const helpersDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "helpers",
);
const mocks: Record<string, string> = {
  "@/lib/supabase/admin": "mock-sync-supabase-admin.mjs",
  "@/lib/supabase/server": "mock-sync-supabase-server.mjs",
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

type SyncInstallationsForUser =
  typeof import("@/services/github-installations").syncInstallationsForUser;
type RefreshOwnedInstallation =
  typeof import("@/services/github-installations").refreshOwnedInstallation;

let syncInstallationsForUser: SyncInstallationsForUser;
let refreshOwnedInstallation: RefreshOwnedInstallation;
let servicesPromise: Promise<void> | null = null;

function loadServices(): Promise<void> {
  servicesPromise ??= import("@/services/github-installations").then(
    (mod) => {
      syncInstallationsForUser = mod.syncInstallationsForUser;
      refreshOwnedInstallation = mod.refreshOwnedInstallation;
    },
  );
  return servicesPromise;
}

interface StoredInstallation {
  id: string;
  installation_id: number;
  account_login: string;
  account_type: string;
  account_id: number;
  status: string;
  target_type: string | null;
  target_login: string | null;
  suspended_at: string | null;
  connected_by_user_id: string | null;
  created_at: string;
  updated_at: string;
}

interface StoredRepository {
  id: string;
  github_repository_id: number;
  owner: string;
  name: string;
  full_name: string;
  default_branch: string;
  installation_id: string | null;
  github_installation_id: number | null;
  connected_by_user_id: string;
  is_active: boolean;
  connection_status: string;
  connection_error: string | null;
  last_synced_at: string | null;
  html_url: string | null;
  private: boolean;
  created_at: string;
  updated_at: string;
}

function syncStore(): {
  github_installations: StoredInstallation[];
  repositories: StoredRepository[];
} {
  return getSyncStore() as {
    github_installations: StoredInstallation[];
    repositories: StoredRepository[];
  };
}

function seedOwnedInstallation(options?: { status?: string }) {
  resetSyncStore();
  resetFakeGitHub();

  const store = syncStore();
  store.github_installations.push({
    id: "inst-row-501",
    installation_id: INSTALLATION_ID,
    account_login: "alice",
    account_type: "User",
    account_id: 1001,
    status: options?.status ?? "active",
    target_type: "User",
    target_login: "alice",
    suspended_at: null,
    connected_by_user_id: USER_A,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  });

  store.repositories.push({
    id: "repo-row-9001",
    github_repository_id: 9001,
    owner: "alice",
    name: "veris-app",
    full_name: "alice/veris-app",
    default_branch: "main",
    installation_id: "inst-row-501",
    github_installation_id: INSTALLATION_ID,
    connected_by_user_id: USER_A,
    is_active: true,
    connection_status: "connected",
    connection_error: null,
    last_synced_at: "2026-01-01T00:00:00.000Z",
    html_url: "https://github.com/alice/veris-app",
    private: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  });

  setFakeInstallation(
    INSTALLATION_ID,
    {
      id: INSTALLATION_ID,
      account: { id: 1001, login: "alice", type: "User" },
      suspended_at: null,
    },
    [
      {
        id: 9001,
        name: "veris-app",
        full_name: "alice/veris-app",
        private: true,
        default_branch: "main",
        html_url: "https://github.com/alice/veris-app",
      },
    ],
  );
}

describe("syncInstallationsForUser multi-tenant isolation", () => {
  test("user B cannot take over installation 501 owned by user A", async () => {
    await loadServices();
    seedOwnedInstallation();

    const result = await syncInstallationsForUser({ userId: USER_B });

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "no_owned_installations");
      assert.equal(
        result.error,
        "No GitHub App installations are linked to your account. Use Connect repository to install or re-authorize the App.",
      );
    }

    const store = syncStore();
    const installation = store.github_installations.find(
      (row) => row.installation_id === INSTALLATION_ID,
    );
    assert.ok(installation);
    assert.equal(installation.connected_by_user_id, USER_A);

    const repos = store.repositories.filter(
      (row) => row.github_installation_id === INSTALLATION_ID,
    );
    assert.equal(repos.length, 1);
    assert.equal(repos[0].connected_by_user_id, USER_A);
    assert.equal(getListInstallationsCallCount(), 0);
  });

  test("user A refreshes own installation 501 and retains ownership", async () => {
    await loadServices();
    seedOwnedInstallation();

    const result = await syncInstallationsForUser({ userId: USER_A });

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.installationCount, 1);
      assert.equal(result.data.repositoryCount, 1);
      assert.deepEqual(result.data.installations, [
        { id: INSTALLATION_ID, account: "alice", repos: 1 },
      ]);
    }

    const store = syncStore();
    const installation = store.github_installations.find(
      (row) => row.installation_id === INSTALLATION_ID,
    );
    assert.ok(installation);
    assert.equal(installation.connected_by_user_id, USER_A);

    const repos = store.repositories.filter(
      (row) => row.github_installation_id === INSTALLATION_ID,
    );
    assert.equal(repos.length, 1);
    assert.equal(repos[0].connected_by_user_id, USER_A);
    assert.equal(getListInstallationsCallCount(), 0);
  });

  test("never calls appOctokit.rest.apps.listInstallations", async () => {
    await loadServices();
    seedOwnedInstallation();

    await syncInstallationsForUser({ userId: USER_B });
    await syncInstallationsForUser({ userId: USER_A });

    assert.equal(getListInstallationsCallCount(), 0);
  });

  test("refreshOwnedInstallation rejects non-owner with forbidden and does not overwrite ownership", async () => {
    await loadServices();
    seedOwnedInstallation();

    const result = await refreshOwnedInstallation({
      installationId: INSTALLATION_ID,
      userId: USER_B,
    });

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "forbidden");
    }

    const store = syncStore();
    assert.equal(store.github_installations[0].connected_by_user_id, USER_A);
    assert.equal(store.repositories[0].connected_by_user_id, USER_A);
    assert.equal(getListInstallationsCallCount(), 0);
  });

  test("ignores deleted installations when syncing for owner", async () => {
    await loadServices();
    seedOwnedInstallation({ status: "deleted" });

    const result = await syncInstallationsForUser({ userId: USER_A });

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "no_owned_installations");
    }
    assert.equal(getListInstallationsCallCount(), 0);
  });
});
