import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { RunAnalysisInput, RunAnalysisOutput } from "@/lib/analysis/orchestrator";
import type { AdminClient } from "@/services/access";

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

interface FakePullsListParams {
  owner: string;
  repo: string;
  state?: string;
  per_page?: number;
  page?: number;
}

interface FakeGitHubPr {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  draft: boolean;
  html_url: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  merged_at: string | null;
  user: { login: string; avatar_url: string } | null;
  head: { ref: string; sha: string };
  base: { ref: string };
}

interface TestMockBridge {
  createAdminClient: () => unknown;
  createInstallationOctokit: (installationId: number) => unknown;
  runPullRequestAnalysis: (input: RunAnalysisInput) => Promise<RunAnalysisOutput>;
  reportAnalysisCheckRun: (input: Record<string, unknown>) => Promise<{
    ok: true;
    data: { checkRunId: number; htmlUrl: string | null; conclusion: string };
  }>;
  updateCheckRunForOverride: (input: Record<string, unknown>) => Promise<{
    ok: true;
    data: { checkRunId: number; htmlUrl: string | null; conclusion: string };
  }>;
}

const MOCK_GLOBAL_KEY = "__verisInstallationAccessMocks" as const;
const mockHost = globalThis as unknown as Record<
  typeof MOCK_GLOBAL_KEY,
  TestMockBridge | undefined
>;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const srcRoot = path.resolve(__dirname, "../..");

const MOCK_SPECIFIERS: Record<string, string> = {
  "@/lib/supabase/admin": "mock://veris-installation-access/supabase-admin",
  "@/lib/supabase/server": "mock://veris-installation-access/supabase-server",
  "@/lib/github/app-auth": "mock://veris-installation-access/github-app-auth",
  "@/lib/analysis/orchestrator":
    "mock://veris-installation-access/analysis-orchestrator",
  "@/services/checks": "mock://veris-installation-access/service-checks",
};

const MOCK_SOURCES: Record<string, string> = {
  "mock://veris-installation-access/supabase-admin": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function createAdminClient() {
      return bridge().createAdminClient();
    }
    export function isAdminClientConfigured() {
      return true;
    }
  `,
  "mock://veris-installation-access/supabase-server": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export async function createClient() {
      return bridge().createAdminClient();
    }
  `,
  "mock://veris-installation-access/github-app-auth": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function createInstallationOctokit(installationId) {
      return bridge().createInstallationOctokit(installationId);
    }
    export function createAppOctokit() {
      throw new Error("Unexpected createAppOctokit call");
    }
    export function isGitHubAppConfigured() {
      return true;
    }
  `,
  "mock://veris-installation-access/analysis-orchestrator": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function runPullRequestAnalysis(input) {
      return bridge().runPullRequestAnalysis(input);
    }
  `,
  "mock://veris-installation-access/service-checks": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function reportAnalysisCheckRun(input) {
      return bridge().reportAnalysisCheckRun(input);
    }
    export function updateCheckRunForOverride(input) {
      return bridge().updateCheckRunForOverride(input);
    }
  `,
};

function resolveTsFile(basePath: string): string | null {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.tsx"),
    `${basePath}.mts`,
    `${basePath}.js`,
    path.join(basePath, "index.js"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

class FakeDb {
  tables: Record<string, Row[]> = {
    github_installations: [],
    repositories: [],
    pull_requests: [],
    analyses: [],
    analysis_events: [],
    tasks: [],
    analysis_changed_files: [],
    analysis_findings: [],
    risk_factors: [],
    affected_areas: [],
  };
  rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  private seq = 0;

  nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  from(table: string) {
    return new FakeQueryBuilder(this, table);
  }

  async rpc(fn: string, args: Record<string, unknown>) {
    this.rpcCalls.push({ fn, args });
    if (fn === "complete_analysis_atomic") {
      const analysisId = args.p_analysis_id;
      const row = this.tables.analyses.find((r) => r.id === analysisId);
      if (row) {
        row.status = "completed";
      }
    }
    return { data: null, error: null };
  }
}

class FakeQueryBuilder {
  private readonly db: FakeDb;
  private readonly table: string;
  private mode: "select" | "insert" | "upsert" | "update" | "delete" = "select";
  private selectColumns = "*";
  private readonly filters: Array<(row: Row) => boolean> = [];
  private orderBy: { column: string; ascending: boolean } | null = null;
  private limitCount: number | null = null;
  private writePayload: Row[] = [];
  private conflictColumns: string[] = [];
  private updatePatch: Row | null = null;
  private executed: Promise<{ data: Row[] | null; error: { message: string } | null }> | null =
    null;

  constructor(db: FakeDb, table: string) {
    this.db = db;
    this.table = table;
  }

  select(columns = "*") {
    this.selectColumns = columns;
    return this;
  }

  eq(column: string, value: unknown) {
    this.filters.push((row) => row[column] === value);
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
    error: { message: string } | null;
  }> {
    if (this.executed) return this.executed;

    this.executed = Promise.resolve().then(() => {
      const store = (this.db.tables[this.table] ??= []);
      const now = new Date().toISOString();

      if (this.mode === "insert") {
        const inserted = this.writePayload.map((item) => {
          const row: Row = {
            id: this.db.nextId(this.table),
            created_at: now,
            updated_at: now,
            ...item,
          };
          store.push(row);
          return { ...row };
        });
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

      // select
      let rows = store
        .filter((row) => this.filters.every((fn) => fn(row)))
        .map((row) => ({ ...row }));

      if (
        this.table === "pull_requests" &&
        this.selectColumns.includes("repositories!inner")
      ) {
        const repos = this.db.tables.repositories ?? [];
        const joined: Row[] = [];
        for (const pr of rows) {
          const repo = repos.find((r) => r.id === pr.repository_id);
          if (repo) {
            joined.push({ ...pr, repositories: { ...repo } });
          }
        }
        rows = joined;
      }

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
    error: { message: string } | null;
  }> {
    const res = await this.run();
    if (res.error) return { data: null, error: res.error };
    return { data: res.data?.[0] ?? null, error: null };
  }

  async single(): Promise<{
    data: Row | null;
    error: { message: string } | null;
  }> {
    const res = await this.run();
    if (res.error) return { data: null, error: res.error };
    if (!res.data || res.data.length !== 1) {
      return { data: null, error: { message: "Expected single row" } };
    }
    return { data: res.data[0], error: null };
  }

  then<TResult1 = { data: Row[] | null; error: { message: string } | null }, TResult2 = never>(
    onFulfilled?:
      | ((value: {
          data: Row[] | null;
          error: { message: string } | null;
        }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.run().then(onFulfilled, onRejected);
  }
}

function buildFakeRunAnalysisOutput(
  input: RunAnalysisInput,
): RunAnalysisOutput {
  return {
    baseSha: "0000000000000000000000000000000000000000",
    headSha: input.headSha,
    context: {
      stats: {
        totalFiles: 1,
        includedFiles: 1,
        excludedFiles: 0,
        truncated: false,
        estimatedTokens: 100,
      },
    } as unknown as RunAnalysisOutput["context"],
    deterministic: {
      filesChanged: 1,
      linesAdded: 5,
      linesDeleted: 2,
      changedFiles: [],
      hasTests: true,
      sensitiveAreas: [],
    } as unknown as RunAnalysisOutput["deterministic"],
    ai: {
      summary: "All checks look good.",
      overallStatus: "no_significant_concerns",
      provider: "mock",
      model: "mock-model",
      findings: [],
    } as unknown as RunAnalysisOutput["ai"],
    intentScope: {
      taskSummary: input.pullRequest.title,
      scopeMatchReason: "Changes match title.",
      classification: "feature",
      scopeMatch: "full",
      coverage: 1,
      scopeScore: 95,
      scopeClassificationDb: "HIGH_COMPLIANCE",
      scopeCreepDetected: false,
      unrelatedFiles: [],
      taskSources: [],
    } as unknown as RunAnalysisOutput["intentScope"],
    risk: {
      riskScore: 10,
      riskClassification: "LOW",
      factors: [],
    },
    impact: {
      impactClassification: "LOW",
      confidence: 0.9,
      explanation: "Localized change.",
      directDependencyCount: 0,
      totalDependencyCount: 0,
      affectedRoutes: [],
      affectedAreas: [],
      graphMeta: { truncated: false },
      impactGraph: null,
    } as unknown as RunAnalysisOutput["impact"],
    finalDecision: {
      finalDecision: "LOW",
      riskScore: 10,
      riskClassification: "LOW",
      scopeScore: 95,
      scopeClassification: "HIGH_COMPLIANCE",
      impactClassification: "LOW",
      reasons: [],
    } as unknown as RunAnalysisOutput["finalDecision"],
    affectedAreas: [],
  };
}

const USER_A = "user-a-id";
const USER_B = "user-b-id";
const INST_A_UUID = "inst-uuid-a";
const GITHUB_INSTALLATION_ID = 502;
const REPO_A_ID = "repo-a-id";
const REPO_B_FORGED_ID = "repo-b-forged-id";
const PR_A_ID = "pr-a-id";
const PR_B_FORGED_ID = "pr-b-forged-id";
const PR_A_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PR_B_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

describe("installation access isolation", () => {
  let hooks: RegisteredHooks | undefined;
  let assertRepositoryAccess: typeof import("@/services/access").assertRepositoryAccess;
  let syncPullRequestsForUser: typeof import("@/services/pull-requests").syncPullRequestsForUser;
  let startPullRequestAnalysis: typeof import("@/services/analyses").startPullRequestAnalysis;

  let db: FakeDb;
  let octokitInstallationIds: number[];
  let pullsListCalls: FakePullsListParams[];
  let orchestratorCalls: RunAnalysisInput[];
  let checkRunCalls: Array<Record<string, unknown>>;
  let fakeGitHubPrs: FakeGitHubPr[];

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

        if (specifier.startsWith("@/")) {
          const target = path.join(srcRoot, specifier.slice(2));
          const resolved = resolveTsFile(target);
          if (resolved) {
            return { url: resolved, shortCircuit: true };
          }
        }

        if (
          (specifier.startsWith("./") || specifier.startsWith("../")) &&
          context.parentURL?.startsWith("file:")
        ) {
          const parentDir = path.dirname(fileURLToPath(context.parentURL));
          const target = path.resolve(parentDir, specifier);
          const resolved = resolveTsFile(target);
          if (resolved) {
            return { url: resolved, shortCircuit: true };
          }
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

    const accessMod = await import("@/services/access");
    const pullRequestsMod = await import("@/services/pull-requests");
    const analysesMod = await import("@/services/analyses");

    assertRepositoryAccess = accessMod.assertRepositoryAccess;
    syncPullRequestsForUser = pullRequestsMod.syncPullRequestsForUser;
    startPullRequestAnalysis = analysesMod.startPullRequestAnalysis;
  });

  after(() => {
    hooks?.deregister?.();
    delete mockHost[MOCK_GLOBAL_KEY];
  });

  beforeEach(() => {
    db = new FakeDb();
    octokitInstallationIds = [];
    pullsListCalls = [];
    orchestratorCalls = [];
    checkRunCalls = [];
    fakeGitHubPrs = [
      {
        id: 9001,
        number: 42,
        title: "Add feature for user A",
        body: "Details",
        state: "open",
        draft: false,
        html_url: "https://github.com/octo-a/app-a/pull/42",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
        closed_at: null,
        merged_at: null,
        user: {
          login: "octo-a",
          avatar_url: "https://avatars.githubusercontent.com/u/1",
        },
        head: { ref: "feat/a", sha: PR_A_SHA },
        base: { ref: "main" },
      },
    ];

    db.tables.github_installations.push({
      id: INST_A_UUID,
      installation_id: GITHUB_INSTALLATION_ID,
      account_login: "octo-a",
      account_type: "User",
      account_id: 101,
      status: "active",
      connected_by_user_id: USER_A,
    });

    // User A's legitimate repository linked to installation 502
    db.tables.repositories.push({
      id: REPO_A_ID,
      github_repository_id: 1001,
      owner: "octo-a",
      name: "app-a",
      full_name: "octo-a/app-a",
      default_branch: "main",
      installation_id: INST_A_UUID,
      github_installation_id: GITHUB_INSTALLATION_ID,
      connected_by_user_id: USER_A,
      is_active: true,
      connection_status: "connected",
    });

    // User B's forged repository pointing at user A's installation 502
    db.tables.repositories.push({
      id: REPO_B_FORGED_ID,
      github_repository_id: 1002,
      owner: "octo-a",
      name: "app-a",
      full_name: "octo-a/app-a",
      default_branch: "main",
      installation_id: null,
      github_installation_id: GITHUB_INSTALLATION_ID,
      connected_by_user_id: USER_B,
      is_active: true,
      connection_status: "connected",
    });

    db.tables.pull_requests.push(
      {
        id: PR_A_ID,
        github_pr_id: 9001,
        repository_id: REPO_A_ID,
        number: 42,
        title: "Legit PR for A",
        description: "Body A",
        author_login: "octo-a",
        author_avatar_url: null,
        source_branch: "feat/a",
        target_branch: "main",
        status: "open",
        is_draft: false,
        head_sha: PR_A_SHA,
        html_url: "https://github.com/octo-a/app-a/pull/42",
      },
      {
        id: PR_B_FORGED_ID,
        github_pr_id: 9002,
        repository_id: REPO_B_FORGED_ID,
        number: 43,
        title: "Forged PR for B",
        description: "Body B",
        author_login: "attacker-b",
        author_avatar_url: null,
        source_branch: "feat/b",
        target_branch: "main",
        status: "open",
        is_draft: false,
        head_sha: PR_B_SHA,
        html_url: "https://github.com/octo-a/app-a/pull/43",
      },
    );

    mockHost[MOCK_GLOBAL_KEY] = {
      createAdminClient: () => db,
      createInstallationOctokit: (installationId: number) => {
        octokitInstallationIds.push(installationId);
        return {
          rest: {
            pulls: {
              list: async (params: FakePullsListParams) => {
                pullsListCalls.push(params);
                return { data: fakeGitHubPrs };
              },
            },
          },
        };
      },
      runPullRequestAnalysis: async (input: RunAnalysisInput) => {
        orchestratorCalls.push(input);
        return buildFakeRunAnalysisOutput(input);
      },
      reportAnalysisCheckRun: async (input: Record<string, unknown>) => {
        checkRunCalls.push(input);
        return {
          ok: true,
          data: { checkRunId: 77, htmlUrl: null, conclusion: "success" },
        };
      },
      updateCheckRunForOverride: async (input: Record<string, unknown>) => {
        checkRunCalls.push(input);
        return {
          ok: true,
          data: { checkRunId: 77, htmlUrl: null, conclusion: "success" },
        };
      },
    };
  });

  describe("assertRepositoryAccess", () => {
    it("allows an active installation linked to the same user", async () => {
      const admin = db as unknown as AdminClient;
      const withId = await assertRepositoryAccess(admin, USER_A, {
        github_installation_id: GITHUB_INSTALLATION_ID,
        installation_id: INST_A_UUID,
        connected_by_user_id: USER_A,
      });
      assert.deepEqual(withId, { ok: true });

      const withoutId = await assertRepositoryAccess(admin, USER_A, {
        github_installation_id: GITHUB_INSTALLATION_ID,
        installation_id: null,
        connected_by_user_id: USER_A,
      });
      assert.deepEqual(withoutId, { ok: true });
    });

    it("rejects mismatched owner, null/missing/inactive installation, or mismatched installation_id", async () => {
      const admin = db as unknown as AdminClient;

      // Repo owned by another user
      assert.deepEqual(
        await assertRepositoryAccess(admin, USER_B, {
          github_installation_id: GITHUB_INSTALLATION_ID,
          installation_id: INST_A_UUID,
          connected_by_user_id: USER_A,
        }),
        { ok: false, code: "forbidden" },
      );

      // Repo owned by B pointing at A's installation 502
      assert.deepEqual(
        await assertRepositoryAccess(admin, USER_B, {
          github_installation_id: GITHUB_INSTALLATION_ID,
          installation_id: null,
          connected_by_user_id: USER_B,
        }),
        { ok: false, code: "forbidden" },
      );

      // Null github_installation_id
      assert.deepEqual(
        await assertRepositoryAccess(admin, USER_A, {
          github_installation_id: null,
          installation_id: INST_A_UUID,
          connected_by_user_id: USER_A,
        }),
        { ok: false, code: "forbidden" },
      );

      // Unknown installation id
      assert.deepEqual(
        await assertRepositoryAccess(admin, USER_A, {
          github_installation_id: 99999,
          installation_id: null,
          connected_by_user_id: USER_A,
        }),
        { ok: false, code: "forbidden" },
      );

      // Mismatched repo.installation_id
      assert.deepEqual(
        await assertRepositoryAccess(admin, USER_A, {
          github_installation_id: GITHUB_INSTALLATION_ID,
          installation_id: "different-inst-uuid",
          connected_by_user_id: USER_A,
        }),
        { ok: false, code: "forbidden" },
      );

      // Inactive installation status
      db.tables.github_installations[0].status = "suspended";
      assert.deepEqual(
        await assertRepositoryAccess(admin, USER_A, {
          github_installation_id: GITHUB_INSTALLATION_ID,
          installation_id: INST_A_UUID,
          connected_by_user_id: USER_A,
        }),
        { ok: false, code: "forbidden" },
      );
    });
  });

  describe("forged repository owned by user B pointing at user A's installation 502", () => {
    it("syncPullRequestsForUser imports 0 PRs and never calls octokit pulls.list", async () => {
      const warnings: unknown[][] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args);
      };

      try {
        const result = await syncPullRequestsForUser({ userId: USER_B });
        assert.equal(result.ok, true);
        if (!result.ok) {
          assert.fail(
            `Expected ok result, got: ${String((result as { error?: unknown }).error)}`,
          );
        }
        assert.equal(result.data.pullRequestCount, 0);
        assert.deepEqual(result.data.repositories, [
          { fullName: "octo-a/app-a", imported: 0 },
        ]);
      } finally {
        console.warn = originalWarn;
      }

      assert.equal(octokitInstallationIds.length, 0);
      assert.equal(pullsListCalls.length, 0);
      assert.equal(warnings.length, 1);

      const serializedWarn = JSON.stringify(warnings[0]);
      assert.ok(serializedWarn.includes(USER_B));
      assert.ok(serializedWarn.includes(REPO_B_FORGED_ID));
      assert.ok(serializedWarn.includes(String(GITHUB_INSTALLATION_ID)));
      assert.equal(serializedWarn.includes("octo-a"), false);
      assert.equal(serializedWarn.includes("app-a"), false);
    });

    it("startPullRequestAnalysis returns code 'unauthorized' and never runs analysis", async () => {
      const result = await startPullRequestAnalysis({
        userId: USER_B,
        pullRequestId: PR_B_FORGED_ID,
      });

      assert.equal(result.ok, false);
      if (result.ok) {
        assert.fail("Expected startPullRequestAnalysis to reject forged repo");
      }
      assert.equal(result.code, "unauthorized");
      assert.equal(orchestratorCalls.length, 0);
      assert.equal(octokitInstallationIds.length, 0);
      assert.equal(db.tables.analyses.length, 0);
    });
  });

  describe("legitimate repository owned by user A linked to installation 502", () => {
    it("syncPullRequestsForUser imports PRs using installation 502", async () => {
      const result = await syncPullRequestsForUser({ userId: USER_A });

      assert.equal(result.ok, true);
      if (!result.ok) {
        assert.fail(
          `Expected ok result, got: ${String((result as { error?: unknown }).error)}`,
        );
      }
      assert.equal(result.data.pullRequestCount, 1);
      assert.deepEqual(result.data.repositories, [
        { fullName: "octo-a/app-a", imported: 1 },
      ]);
      assert.deepEqual(octokitInstallationIds, [GITHUB_INSTALLATION_ID]);
      assert.equal(pullsListCalls.length, 1);
      assert.equal(pullsListCalls[0].owner, "octo-a");
      assert.equal(pullsListCalls[0].repo, "app-a");
    });

    it("startPullRequestAnalysis succeeds and runs analysis for installation 502", async () => {
      const result = await startPullRequestAnalysis({
        userId: USER_A,
        pullRequestId: PR_A_ID,
      });

      assert.equal(result.ok, true);
      if (!result.ok) {
        assert.fail(
          `Expected ok result, got: ${String((result as { error?: unknown }).error)}`,
        );
      }
      assert.equal(result.data.reused, false);
      assert.equal(orchestratorCalls.length, 1);
      assert.equal(orchestratorCalls[0].installationId, GITHUB_INSTALLATION_ID);
      assert.equal(orchestratorCalls[0].headSha, PR_A_SHA);
      assert.equal(db.rpcCalls.length, 1);
      assert.equal(db.rpcCalls[0].fn, "complete_analysis_atomic");
      assert.equal(checkRunCalls.length, 1);
    });
  });
});
