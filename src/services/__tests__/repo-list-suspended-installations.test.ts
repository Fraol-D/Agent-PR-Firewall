/**
 * Tests for filtering disconnected/inactive repositories and handling
 * suspended/unsuspended GitHub App installations.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/services/__tests__/repo-list-suspended-installations.test.ts
 */

import assert from "node:assert/strict";
import module from "node:module";
import { after, before, beforeEach, describe, it } from "node:test";

interface ResolveContext {
  parentURL?: string;
}

interface ResolveResult {
  url: string;
  shortCircuit?: boolean;
  format?: string;
}

interface LoadContext {
  format?: string;
}

interface LoadResult {
  source?: string | ArrayBufferView;
  format?: string;
  shortCircuit?: boolean;
}

interface RegisteredHooks {
  deregister?: () => void;
}

type RegisterHooksFn = (hooks: {
  resolve?: (
    specifier: string,
    context: ResolveContext,
    nextResolve: (specifier: string, context?: ResolveContext) => ResolveResult,
  ) => ResolveResult;
  load?: (
    url: string,
    context: LoadContext,
    nextLoad: (url: string, context?: LoadContext) => LoadResult,
  ) => LoadResult;
}) => RegisteredHooks;

type Row = Record<string, unknown>;

interface TestMockBridge {
  createAdminClient: () => unknown;
  createServerClient: () => unknown;
}

const MOCK_GLOBAL_KEY = "__verisRepoSuspendedInstallationsMocks" as const;
const mockHost = globalThis as unknown as Record<
  typeof MOCK_GLOBAL_KEY,
  TestMockBridge | undefined
>;

const MOCK_SPECIFIERS: Record<string, string> = {
  "@/lib/supabase/admin": "mock://veris-suspended-installations/supabase-admin",
  "@/lib/supabase/server":
    "mock://veris-suspended-installations/supabase-server",
  "@/lib/github/app-auth":
    "mock://veris-suspended-installations/github-app-auth",
};

const MOCK_SOURCES: Record<string, string> = {
  "mock://veris-suspended-installations/supabase-admin": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function createAdminClient() {
      return bridge().createAdminClient();
    }
    export function isAdminClientConfigured() {
      return true;
    }
  `,
  "mock://veris-suspended-installations/supabase-server": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export async function createClient() {
      return bridge().createServerClient();
    }
  `,
  "mock://veris-suspended-installations/github-app-auth": `
    export function createInstallationOctokit() {
      throw new Error("Unexpected createInstallationOctokit call");
    }
    export function createAppOctokit() {
      throw new Error("Unexpected createAppOctokit call");
    }
    export function isGitHubAppConfigured() {
      return true;
    }
  `,
};

class FakeDb {
  tables: Record<string, Row[]> = {
    github_installations: [],
    repositories: [],
    webhook_deliveries: [],
  };
  private seq = 0;

  nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  from(table: string) {
    return new FakeQueryBuilder(this, table);
  }
}

class FakeQueryBuilder {
  private readonly db: FakeDb;
  private readonly table: string;
  private mode: "select" | "insert" | "upsert" | "update" | "delete" = "select";
  private readonly filters: Array<(row: Row) => boolean> = [];
  private orderBy: { column: string; ascending: boolean } | null = null;
  private limitCount: number | null = null;
  private writePayload: Row[] = [];
  private conflictColumns: string[] = [];
  private updatePatch: Row | null = null;
  private executed: Promise<{
    data: Row[] | null;
    error: { message: string; code?: string } | null;
  }> | null = null;

  constructor(db: FakeDb, table: string) {
    this.db = db;
    this.table = table;
  }

  select(_columns = "*") {
    return this;
  }

  eq(column: string, value: unknown) {
    this.filters.push((row) => row[column] === value);
    return this;
  }

  neq(column: string, value: unknown) {
    this.filters.push((row) => row[column] !== value);
    return this;
  }

  in(column: string, values: unknown[]) {
    this.filters.push((row) => values.includes(row[column]));
    return this;
  }

  order(column: string, options?: { ascending?: boolean }) {
    this.orderBy = { column, ascending: options?.ascending ?? true };
    return this;
  }

  limit(count: number) {
    this.limitCount = count;
    return this;
  }

  insert(payload: Row | Row[]) {
    this.mode = "insert";
    this.writePayload = Array.isArray(payload) ? payload : [payload];
    return this;
  }

  upsert(payload: Row | Row[], options?: { onConflict?: string }) {
    this.mode = "upsert";
    this.writePayload = Array.isArray(payload) ? payload : [payload];
    this.conflictColumns = options?.onConflict
      ? options.onConflict.split(",").map((c) => c.trim())
      : [];
    return this;
  }

  update(patch: Row) {
    this.mode = "update";
    this.updatePatch = patch;
    return this;
  }

  delete() {
    this.mode = "delete";
    return this;
  }

  private run(): Promise<{
    data: Row[] | null;
    error: { message: string; code?: string } | null;
  }> {
    if (this.executed) return this.executed;

    this.executed = Promise.resolve().then(() => {
      const store = (this.db.tables[this.table] ??= []);
      const now = new Date().toISOString();

      if (this.mode === "insert") {
        const inserted: Row[] = [];
        for (const item of this.writePayload) {
          if (
            this.table === "webhook_deliveries" &&
            store.some((r) => r.delivery_id === item.delivery_id)
          ) {
            return {
              data: null,
              error: { message: "duplicate delivery_id", code: "23505" },
            };
          }
          const row: Row = {
            id: this.db.nextId(this.table),
            created_at: now,
            updated_at: now,
            ...item,
          };
          store.push(row);
          inserted.push({ ...row });
        }
        return { data: inserted, error: null };
      }

      if (this.mode === "upsert") {
        const resultRows: Row[] = [];
        for (const item of this.writePayload) {
          const existing =
            this.conflictColumns.length > 0
              ? store.find((row) =>
                  this.conflictColumns.every((col) => row[col] === item[col]),
                )
              : undefined;
          if (existing) {
            Object.assign(existing, item);
            resultRows.push({ ...existing });
          } else {
            const row: Row = {
              id: this.db.nextId(this.table),
              created_at: now,
              updated_at: now,
              ...item,
            };
            store.push(row);
            resultRows.push({ ...row });
          }
        }
        return { data: resultRows, error: null };
      }

      if (this.mode === "update") {
        const updated: Row[] = [];
        for (const row of store) {
          if (this.filters.every((fn) => fn(row))) {
            Object.assign(row, this.updatePatch ?? {});
            updated.push({ ...row });
          }
        }
        return { data: updated, error: null };
      }

      if (this.mode === "delete") {
        const remaining: Row[] = [];
        const deleted: Row[] = [];
        for (const row of store) {
          if (this.filters.every((fn) => fn(row))) {
            deleted.push({ ...row });
          } else {
            remaining.push(row);
          }
        }
        this.db.tables[this.table] = remaining;
        return { data: deleted, error: null };
      }

      let rows = store
        .filter((row) => this.filters.every((fn) => fn(row)))
        .map((row) => ({ ...row }));

      if (this.orderBy) {
        const { column, ascending } = this.orderBy;
        rows.sort((a, b) => {
          const av = a[column];
          const bv = b[column];
          if (av === bv) return 0;
          if (av == null) return 1;
          if (bv == null) return -1;
          const cmp =
            typeof av === "number" && typeof bv === "number"
              ? av - bv
              : String(av).localeCompare(String(bv));
          return ascending ? cmp : -cmp;
        });
      }

      if (this.limitCount != null) {
        rows = rows.slice(0, this.limitCount);
      }

      return { data: rows, error: null };
    });

    return this.executed;
  }

  async maybeSingle(): Promise<{
    data: Row | null;
    error: { message: string; code?: string } | null;
  }> {
    const res = await this.run();
    if (res.error) return { data: null, error: res.error };
    return { data: res.data?.[0] ?? null, error: null };
  }

  async single(): Promise<{
    data: Row | null;
    error: { message: string; code?: string } | null;
  }> {
    const res = await this.run();
    if (res.error) return { data: null, error: res.error };
    if (!res.data || res.data.length !== 1) {
      return { data: null, error: { message: "Expected single row" } };
    }
    return { data: res.data[0], error: null };
  }

  then<
    TResult1 = {
      data: Row[] | null;
      error: { message: string; code?: string } | null;
    },
    TResult2 = never,
  >(
    onFulfilled?:
      | ((value: {
          data: Row[] | null;
          error: { message: string; code?: string } | null;
        }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onRejected?:
      | ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
      | null,
  ): Promise<TResult1 | TResult2> {
    return this.run().then(onFulfilled, onRejected);
  }
}

const USER_A = "user-a";
const USER_B = "user-b";
const INST_1_UUID = "inst-uuid-1";
const INST_1_GH_ID = 701;
const INST_2_UUID = "inst-uuid-2";
const INST_2_GH_ID = 702;

function makeInstallationRow(overrides: Partial<Row> = {}): Row {
  return {
    id: INST_1_UUID,
    installation_id: INST_1_GH_ID,
    account_login: "mergeta",
    account_type: "Organization",
    account_id: 2001,
    status: "active",
    target_type: "Organization",
    target_login: "mergeta",
    suspended_at: null,
    connected_by_user_id: USER_A,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeRepositoryRow(overrides: Partial<Row> = {}): Row {
  return {
    id: "repo-1",
    github_repository_id: 1001,
    owner: "mergeta",
    name: "backend",
    full_name: "mergeta/backend",
    default_branch: "main",
    installation_id: INST_1_UUID,
    github_installation_id: INST_1_GH_ID,
    connected_by_user_id: USER_A,
    is_active: true,
    connection_status: "connected",
    connection_error: null,
    last_synced_at: "2026-01-01T00:00:00.000Z",
    html_url: "https://github.com/mergeta/backend",
    private: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("repositories and suspended GitHub App installations", () => {
  let hooks: RegisteredHooks | undefined;
  let listUserRepositories: typeof import("@/services/repositories").listUserRepositories;
  let getUserRepositoryById: typeof import("@/services/repositories").getUserRepositoryById;
  let processGitHubWebhook: typeof import("@/services/github-events").processGitHubWebhook;
  let syncRepositoriesFromWebhookAdmin: typeof import("@/services/github-installations").syncRepositoriesFromWebhookAdmin;

  let db: FakeDb;

  before(async () => {
    const registerHooks = (
      module as unknown as { registerHooks?: RegisterHooksFn }
    ).registerHooks;
    if (typeof registerHooks !== "function") {
      throw new Error("Node.js module.registerHooks is required for this test");
    }

    hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        const mockUrl = MOCK_SPECIFIERS[specifier];
        if (mockUrl) {
          return { url: mockUrl, format: "module", shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        const source = MOCK_SOURCES[url];
        if (source !== undefined) {
          return { format: "module", shortCircuit: true, source };
        }
        return nextLoad(url, context);
      },
    });

    const repositoriesMod = await import("@/services/repositories");
    const githubEventsMod = await import("@/services/github-events");
    const githubInstallationsMod = await import(
      "@/services/github-installations"
    );

    listUserRepositories = repositoriesMod.listUserRepositories;
    getUserRepositoryById = repositoriesMod.getUserRepositoryById;
    processGitHubWebhook = githubEventsMod.processGitHubWebhook;
    syncRepositoriesFromWebhookAdmin =
      githubInstallationsMod.syncRepositoriesFromWebhookAdmin;
  });

  after(() => {
    hooks?.deregister?.();
    delete mockHost[MOCK_GLOBAL_KEY];
  });

  beforeEach(() => {
    db = new FakeDb();
    mockHost[MOCK_GLOBAL_KEY] = {
      createAdminClient: () => db,
      createServerClient: () => db,
    };
  });

  it("listUserRepositories returns only active, non-disconnected rows for the user", async () => {
    db.tables.repositories.push(
      makeRepositoryRow({
        id: "repo-active-connected",
        github_repository_id: 1001,
        full_name: "mergeta/active-connected",
        is_active: true,
        connection_status: "connected",
        updated_at: "2026-01-03T00:00:00.000Z",
      }),
      makeRepositoryRow({
        id: "repo-active-pending",
        github_repository_id: 1002,
        full_name: "mergeta/active-pending",
        is_active: true,
        connection_status: "pending",
        updated_at: "2026-01-02T00:00:00.000Z",
      }),
      makeRepositoryRow({
        id: "repo-active-disconnected",
        github_repository_id: 1003,
        full_name: "mergeta/active-disconnected",
        is_active: true,
        connection_status: "disconnected",
      }),
      makeRepositoryRow({
        id: "repo-inactive-connected",
        github_repository_id: 1004,
        full_name: "mergeta/inactive-connected",
        is_active: false,
        connection_status: "connected",
      }),
      makeRepositoryRow({
        id: "repo-inactive-disconnected",
        github_repository_id: 1005,
        full_name: "mergeta/inactive-disconnected",
        is_active: false,
        connection_status: "disconnected",
      }),
      makeRepositoryRow({
        id: "repo-other-user",
        github_repository_id: 1006,
        full_name: "other/active-connected",
        connected_by_user_id: USER_B,
        is_active: true,
        connection_status: "connected",
      }),
    );

    const result = await listUserRepositories(USER_A);

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(
        result.data.map((repo) => repo.id),
        ["repo-active-connected", "repo-active-pending"],
      );
    }
  });

  it("getUserRepositoryById returns null for a disconnected or inactive row", async () => {
    db.tables.repositories.push(
      makeRepositoryRow({
        id: "repo-active",
        github_repository_id: 2001,
        is_active: true,
        connection_status: "connected",
      }),
      makeRepositoryRow({
        id: "repo-disconnected",
        github_repository_id: 2002,
        is_active: true,
        connection_status: "disconnected",
      }),
      makeRepositoryRow({
        id: "repo-inactive",
        github_repository_id: 2003,
        is_active: false,
        connection_status: "connected",
      }),
      makeRepositoryRow({
        id: "repo-inactive-disconnected",
        github_repository_id: 2004,
        is_active: false,
        connection_status: "disconnected",
      }),
    );

    const active = await getUserRepositoryById(USER_A, "repo-active");
    assert.equal(active.ok, true);
    if (active.ok) {
      assert.equal(active.data?.id, "repo-active");
    }

    const disconnected = await getUserRepositoryById(
      USER_A,
      "repo-disconnected",
    );
    assert.equal(disconnected.ok, true);
    if (disconnected.ok) {
      assert.equal(disconnected.data, null);
    }

    const inactive = await getUserRepositoryById(USER_A, "repo-inactive");
    assert.equal(inactive.ok, true);
    if (inactive.ok) {
      assert.equal(inactive.data, null);
    }

    const both = await getUserRepositoryById(
      USER_A,
      "repo-inactive-disconnected",
    );
    assert.equal(both.ok, true);
    if (both.ok) {
      assert.equal(both.data, null);
    }
  });

  it("installation suspend event marks that installation's repos disconnected and leaves other installations alone", async () => {
    db.tables.github_installations.push(
      makeInstallationRow({
        id: INST_1_UUID,
        installation_id: INST_1_GH_ID,
        status: "active",
        connected_by_user_id: USER_A,
      }),
      makeInstallationRow({
        id: INST_2_UUID,
        installation_id: INST_2_GH_ID,
        account_login: "other-org",
        account_id: 2002,
        status: "active",
        connected_by_user_id: USER_A,
      }),
    );

    db.tables.repositories.push(
      makeRepositoryRow({
        id: "repo-inst1-a",
        github_repository_id: 3001,
        full_name: "mergeta/backend",
        installation_id: INST_1_UUID,
        github_installation_id: INST_1_GH_ID,
        connected_by_user_id: USER_A,
        is_active: true,
        connection_status: "connected",
      }),
      makeRepositoryRow({
        id: "repo-inst1-b",
        github_repository_id: 3002,
        full_name: "mergeta/frontend",
        installation_id: INST_1_UUID,
        github_installation_id: INST_1_GH_ID,
        connected_by_user_id: USER_B,
        is_active: true,
        connection_status: "connected",
      }),
      makeRepositoryRow({
        id: "repo-inst2",
        github_repository_id: 3003,
        owner: "other-org",
        name: "api",
        full_name: "other-org/api",
        installation_id: INST_2_UUID,
        github_installation_id: INST_2_GH_ID,
        connected_by_user_id: USER_A,
        is_active: true,
        connection_status: "connected",
      }),
    );

    const suspendedAt = "2026-04-01T10:00:00.000Z";
    const result = await processGitHubWebhook(
      {
        deliveryId: "delivery-suspend-1",
        eventType: "installation",
        action: "suspend",
      },
      {
        action: "suspend",
        installation: {
          id: INST_1_GH_ID,
          account: { login: "mergeta", id: 2001, type: "Organization" },
          suspended_at: suspendedAt,
        },
      },
    );

    assert.equal(result.status, "ok");

    const inst1 = db.tables.github_installations.find(
      (row) => row.installation_id === INST_1_GH_ID,
    );
    assert.equal(inst1?.status, "suspended");
    assert.equal(inst1?.suspended_at, suspendedAt);

    const repo1a = db.tables.repositories.find((r) => r.id === "repo-inst1-a");
    const repo1b = db.tables.repositories.find((r) => r.id === "repo-inst1-b");
    const repo2 = db.tables.repositories.find((r) => r.id === "repo-inst2");

    assert.equal(repo1a?.connection_status, "disconnected");
    assert.equal(repo1a?.is_active, false);
    assert.equal(repo1b?.connection_status, "disconnected");
    assert.equal(repo1b?.is_active, false);

    assert.equal(repo2?.connection_status, "connected");
    assert.equal(repo2?.is_active, true);
  });

  it("installation unsuspend reactivates only the installation owner's disconnected repos", async () => {
    db.tables.github_installations.push(
      makeInstallationRow({
        id: INST_1_UUID,
        installation_id: INST_1_GH_ID,
        status: "suspended",
        suspended_at: "2026-04-01T10:00:00.000Z",
        connected_by_user_id: USER_A,
      }),
    );

    db.tables.repositories.push(
      makeRepositoryRow({
        id: "repo-owner-disconnected",
        github_repository_id: 4001,
        full_name: "mergeta/backend",
        installation_id: INST_1_UUID,
        github_installation_id: INST_1_GH_ID,
        connected_by_user_id: USER_A,
        is_active: false,
        connection_status: "disconnected",
      }),
      makeRepositoryRow({
        id: "repo-other-user-disconnected",
        github_repository_id: 4002,
        full_name: "mergeta/stale-other",
        installation_id: INST_1_UUID,
        github_installation_id: INST_1_GH_ID,
        connected_by_user_id: USER_B,
        is_active: false,
        connection_status: "disconnected",
      }),
      makeRepositoryRow({
        id: "repo-owner-error",
        github_repository_id: 4003,
        full_name: "mergeta/errored",
        installation_id: INST_1_UUID,
        github_installation_id: INST_1_GH_ID,
        connected_by_user_id: USER_A,
        is_active: false,
        connection_status: "error",
      }),
    );

    const result = await processGitHubWebhook(
      {
        deliveryId: "delivery-unsuspend-1",
        eventType: "installation",
        action: "unsuspend",
      },
      {
        action: "unsuspend",
        installation: {
          id: INST_1_GH_ID,
          account: { login: "mergeta", id: 2001, type: "Organization" },
          suspended_at: null,
        },
      },
    );

    assert.equal(result.status, "ok");

    const inst1 = db.tables.github_installations.find(
      (row) => row.installation_id === INST_1_GH_ID,
    );
    assert.equal(inst1?.status, "active");
    assert.equal(inst1?.suspended_at, null);

    const ownerRepo = db.tables.repositories.find(
      (r) => r.id === "repo-owner-disconnected",
    );
    const otherUserRepo = db.tables.repositories.find(
      (r) => r.id === "repo-other-user-disconnected",
    );
    const errorRepo = db.tables.repositories.find(
      (r) => r.id === "repo-owner-error",
    );

    assert.equal(ownerRepo?.connection_status, "connected");
    assert.equal(ownerRepo?.is_active, true);

    assert.equal(otherUserRepo?.connection_status, "disconnected");
    assert.equal(otherUserRepo?.is_active, false);

    assert.equal(errorRepo?.connection_status, "error");
    assert.equal(errorRepo?.is_active, false);
  });

  it("syncRepositoriesFromWebhookAdmin on a suspended installation keeps it suspended", async () => {
    const suspendedAt = "2026-04-01T10:00:00.000Z";
    db.tables.github_installations.push(
      makeInstallationRow({
        id: INST_1_UUID,
        installation_id: INST_1_GH_ID,
        status: "suspended",
        suspended_at: suspendedAt,
        connected_by_user_id: USER_A,
      }),
    );

    await syncRepositoriesFromWebhookAdmin({
      installationId: INST_1_GH_ID,
      accountLogin: "mergeta",
      accountType: "Organization",
      accountId: 2001,
      added: [
        {
          id: 5001,
          name: "new-repo",
          full_name: "mergeta/new-repo",
          private: true,
        },
      ],
      removed: [],
    });

    const inst1 = db.tables.github_installations.find(
      (row) => row.installation_id === INST_1_GH_ID,
    );
    assert.equal(inst1?.status, "suspended");
    assert.equal(inst1?.suspended_at, suspendedAt);

    const addedRepo = db.tables.repositories.find(
      (r) => r.github_repository_id === 5001,
    );
    assert.ok(addedRepo);
    assert.equal(addedRepo.connection_status, "disconnected");
    assert.equal(addedRepo.is_active, false);

    const listed = await listUserRepositories(USER_A);
    assert.equal(listed.ok, true);
    if (listed.ok) {
      assert.deepEqual(listed.data, []);
    }
  });
});
