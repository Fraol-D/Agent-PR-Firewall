/**
 * Service test for read-time evidence verification in getAnalysisDetail.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/services/__tests__/analysis-detail-evidence.test.ts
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
type DbError = { message: string; code?: string };

interface TestMockBridge {
  createAdminClient: () => unknown;
  createServerClient: () => unknown;
}

const MOCK_GLOBAL_KEY = "__verisEvidenceDetailMocks" as const;
const mockHost = globalThis as unknown as Record<
  typeof MOCK_GLOBAL_KEY,
  TestMockBridge | undefined
>;

const MOCK_SPECIFIERS: Record<string, string> = {
  "@/lib/supabase/admin": "mock://veris-ev/supabase-admin",
  "@/lib/supabase/server": "mock://veris-ev/supabase-server",
  "@/lib/analysis/orchestrator": "mock://veris-ev/orchestrator",
  "@/services/checks": "mock://veris-ev/checks",
};

const MOCK_SOURCES: Record<string, string> = {
  "mock://veris-ev/supabase-admin": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function createAdminClient() {
      return bridge().createAdminClient();
    }
    export function isAdminClientConfigured() {
      return true;
    }
  `,
  "mock://veris-ev/supabase-server": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export async function createClient() {
      return bridge().createServerClient();
    }
  `,
  "mock://veris-ev/orchestrator": `
    export async function runPullRequestAnalysis() {
      throw new Error("orchestrator stubbed in evidence detail tests");
    }
  `,
  "mock://veris-ev/checks": `
    export async function reportAnalysisCheckRun() {
      return { ok: true, data: { checkRunId: 1, htmlUrl: null, conclusion: "success" } };
    }
  `,
};

class FakeAnalysisDb {
  tables: Record<string, Row[]> = {
    analyses: [],
    pull_requests: [],
    analysis_findings: [],
    analysis_changed_files: [],
    affected_areas: [],
    analysis_events: [],
  };

  from(table: string) {
    return new FakeQueryBuilder(this, table);
  }
}

class FakeQueryBuilder {
  private readonly db: FakeAnalysisDb;
  private readonly table: string;
  private readonly filters: Array<(row: Row) => boolean> = [];
  private orderBy: { column: string; ascending: boolean } | null = null;

  constructor(db: FakeAnalysisDb, table: string) {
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

  in(column: string, values: unknown[]) {
    this.filters.push((row) => values.includes(row[column]));
    return this;
  }

  order(column: string, options?: { ascending?: boolean }) {
    this.orderBy = { column, ascending: options?.ascending ?? true };
    return this;
  }

  private run(): Promise<{ data: Row[] | null; error: DbError | null }> {
    const store = this.db.tables[this.table] ?? [];
    const rows = store
      .filter((row) => this.filters.every((fn) => fn(row)))
      .map((row) => structuredClone(row));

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

    return Promise.resolve({ data: rows, error: null });
  }

  async maybeSingle(): Promise<{ data: Row | null; error: DbError | null }> {
    const res = await this.run();
    return { data: res.data?.[0] ?? null, error: res.error };
  }

  then<
    TResult1 = { data: Row[] | null; error: DbError | null },
    TResult2 = never,
  >(
    onFulfilled?:
      | ((value: {
          data: Row[] | null;
          error: DbError | null;
        }) => TResult1 | PromiseLike<TResult1>)
      | null,
    onRejected?:
      | ((reason: unknown) => TResult2 | PromiseLike<TResult2>)
      | null,
  ): Promise<TResult1 | TResult2> {
    return this.run().then(onFulfilled, onRejected);
  }
}

const OWNER_ID = "user-owner-1";
const PR_ID = "pr-ev-1";
const ANALYSIS_ID = "analysis-ev-1";

function seedAnalysis(db: FakeAnalysisDb, patchExcerpt: string | null) {
  db.tables.pull_requests.push({
    id: PR_ID,
    repository_id: "repo-1",
    head_sha: "abc123def456",
    repositories: { connected_by_user_id: OWNER_ID },
  });

  db.tables.analyses.push({
    id: ANALYSIS_ID,
    pull_request_id: PR_ID,
    analysis_version: 1,
    status: "completed",
    head_sha: "abc123def456",
    overall_status: "review_recommended",
    error_message: null,
    files_changed: 2,
    lines_added: 10,
    lines_deleted: 2,
    provider: "openrouter",
    model: "test-model",
    deterministic_result: null,
    context_stats: null,
    duration_ms: 50,
    risk_score: 55,
    risk_classification: "HIGH",
    scope_score: 85,
    scope_classification: "HIGH_COMPLIANCE",
    impact_classification: "MEDIUM",
    final_decision: "REVIEW_REQUIRED",
    summary: "Auth route missing check",
    started_at: "2026-01-01T00:00:00.000Z",
    completed_at: "2026-01-01T00:00:01.000Z",
    created_at: "2026-01-01T00:00:00.000Z",
  });

  db.tables.analysis_changed_files.push(
    {
      id: "cf-1",
      analysis_id: ANALYSIS_ID,
      path: "src/app/api/x/route.ts",
      previous_path: null,
      status: "modified",
      additions: 8,
      deletions: 2,
      category: "authentication",
      is_binary: false,
      excluded_from_ai: false,
      exclude_reason: null,
      patch_excerpt: patchExcerpt,
    },
    {
      id: "cf-2",
      analysis_id: ANALYSIS_ID,
      path: "public/diagram.png",
      previous_path: null,
      status: "modified",
      additions: 0,
      deletions: 0,
      category: "unknown",
      is_binary: true,
      excluded_from_ai: true,
      exclude_reason: "Binary or media file",
      patch_excerpt: null,
    },
  );

  db.tables.analysis_findings.push(
    {
      id: "finding-verified",
      analysis_id: ANALYSIS_ID,
      category: "SECURITY",
      severity: "high",
      title: "Missing tenant authorization check",
      summary: "Route queries with admin client without ownership check",
      explanation: "Admin client query lacks ownership guard",
      evidence:
        "Calls `createAdminClient()` to query `analysis_findings` without checking user_id.",
      affected_files: ["src/app/api/x/route.ts"],
      confidence: 0.9,
      is_inference: false,
      sort_order: 0,
    },
    {
      id: "finding-unverified",
      analysis_id: ANALYSIS_ID,
      category: "RELIABILITY",
      severity: "low",
      title: "Cited file outside diff",
      summary: "Mentions file not in changed files",
      explanation: "Hallucinated path",
      evidence: "Calls `someMissingFn()`",
      affected_files: ["src/not-in-pr.ts"],
      confidence: 0.4,
      is_inference: true,
      sort_order: 1,
    },
    {
      id: "finding-unavailable",
      analysis_id: ANALYSIS_ID,
      category: "OTHER",
      severity: "info",
      title: "Binary file updated",
      summary: "Binary asset changed",
      explanation: "Asset updated",
      evidence: "Binary header `PNG` updated",
      affected_files: ["public/diagram.png"],
      confidence: 0.5,
      is_inference: false,
      sort_order: 2,
    },
  );
}

describe("getAnalysisDetail evidence verification hydration", () => {
  let hooks: RegisteredHooks | undefined;
  let getAnalysisDetail: typeof import("@/services/analyses").getAnalysisDetail;
  let db: FakeAnalysisDb;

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

    const analysesMod = await import("@/services/analyses");
    getAnalysisDetail = analysesMod.getAnalysisDetail;
  });

  after(() => {
    hooks?.deregister?.();
    delete mockHost[MOCK_GLOBAL_KEY];
  });

  beforeEach(() => {
    db = new FakeAnalysisDb();
    mockHost[MOCK_GLOBAL_KEY] = {
      createAdminClient: () => db,
      createServerClient: () => db,
    };
  });

  it("attaches JSON-serializable evidenceVerification to findings without altering decision fields", async () => {
    const patch = [
      "@@ -20,3 +22,5 @@ export async function GET() {",
      "  const supabase = createAdminClient();",
      "+ const { data } = await supabase.from('analysis_findings').select(user_id);",
      "+ return Response.json(data);",
      " }",
    ].join("\n");

    seedAnalysis(db, patch);
    const withPatch = await getAnalysisDetail(OWNER_ID, ANALYSIS_ID, null);
    assert.equal(withPatch.ok, true);
    if (!withPatch.ok || !withPatch.data) return;

    assert.equal(withPatch.data.findings.length, 3);

    const [verified, unverified, unavailable] = withPatch.data.findings;
    assert.equal(verified.evidenceVerification?.status, "verified");
    assert.equal(verified.evidenceVerification?.file, "src/app/api/x/route.ts");
    assert.equal(verified.evidenceVerification?.lines, "22-25");
    assert.ok(
      verified.evidenceVerification?.snippet?.includes("analysis_findings"),
    );
    assert.deepEqual(verified.evidenceVerification?.missingTokens, []);

    assert.equal(unverified.evidenceVerification?.status, "unverified");
    assert.equal(
      unverified.evidenceVerification?.reason,
      "cited file is not part of this change",
    );

    assert.equal(unavailable.evidenceVerification?.status, "unavailable");
    assert.equal(unavailable.evidenceVerification?.file, "public/diagram.png");

    // Round-trip JSON serializability
    const roundTripped = JSON.parse(JSON.stringify(withPatch.data));
    assert.deepEqual(
      roundTripped.findings.map((f: { evidenceVerification: unknown }) => f.evidenceVerification),
      withPatch.data.findings.map((f) => f.evidenceVerification),
    );

    // Compare against the same analysis without patch_excerpt to confirm decision & scoring fields are untouched
    db = new FakeAnalysisDb();
    mockHost[MOCK_GLOBAL_KEY] = {
      createAdminClient: () => db,
      createServerClient: () => db,
    };
    seedAnalysis(db, null);

    const withoutPatch = await getAnalysisDetail(OWNER_ID, ANALYSIS_ID, null);
    assert.equal(withoutPatch.ok, true);
    if (!withoutPatch.ok || !withoutPatch.data) return;

    assert.equal(
      withoutPatch.data.findings[0].evidenceVerification?.status,
      "unavailable",
    );
    assert.equal(withPatch.data.finalDecision, withoutPatch.data.finalDecision);
    assert.equal(withPatch.data.decision, withoutPatch.data.decision);
    assert.equal(withPatch.data.overallStatus, withoutPatch.data.overallStatus);
    assert.equal(withPatch.data.riskScore, withoutPatch.data.riskScore);
    assert.equal(
      withPatch.data.riskClassification,
      withoutPatch.data.riskClassification,
    );
    assert.equal(withPatch.data.scopeScore, withoutPatch.data.scopeScore);
    assert.equal(
      withPatch.data.scopeClassification,
      withoutPatch.data.scopeClassification,
    );
    assert.equal(
      withPatch.data.impactClassification,
      withoutPatch.data.impactClassification,
    );
    assert.equal(
      withPatch.data.overallConfidence,
      withoutPatch.data.overallConfidence,
    );
    assert.deepEqual(
      withPatch.data.finalDecisionResult,
      withoutPatch.data.finalDecisionResult,
    );
  });
});
