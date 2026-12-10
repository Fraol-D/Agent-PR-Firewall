/**
 * Server-side Failure Knowledge Base service tests.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/services/__tests__/knowledge-base.test.ts
 */

import assert from "node:assert/strict";
import module from "node:module";
import { after, before, beforeEach, describe, it } from "node:test";

import type { DecisionEngineResult } from "@/lib/analysis/decision-engine";
import type { ImpactAnalysisResult } from "@/lib/analysis/impact";
import { buildPersistedContextStats } from "@/lib/analysis/persisted-context-stats";
import type { IntentScopeResult } from "@/lib/analysis/scope/types";
import type { KbPredictedFailureMode } from "@/lib/analysis/types";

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
type DbError = {
  message: string;
  code?: string;
  details?: string;
  hint?: string;
};

interface TestMockBridge {
  createAdminClient: () => unknown;
  createServerClient: () => unknown;
}

const MOCK_GLOBAL_KEY = "__verisKnowledgeBaseMocks" as const;
const mockHost = globalThis as unknown as Record<
  typeof MOCK_GLOBAL_KEY,
  TestMockBridge | undefined
>;

const MOCK_SPECIFIERS: Record<string, string> = {
  "@/lib/supabase/admin": "mock://veris-kb/supabase-admin",
  "@/lib/supabase/server": "mock://veris-kb/supabase-server",
  "@/lib/analysis/orchestrator": "mock://veris-kb/orchestrator",
  "@/services/checks": "mock://veris-kb/checks",
};

const MOCK_SOURCES: Record<string, string> = {
  "mock://veris-kb/supabase-admin": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function createAdminClient() {
      return bridge().createAdminClient();
    }
    export function isAdminClientConfigured() {
      return true;
    }
  `,
  "mock://veris-kb/supabase-server": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export async function createClient() {
      return bridge().createServerClient();
    }
  `,
  "mock://veris-kb/orchestrator": `
    export async function runPullRequestAnalysis() {
      throw new Error("orchestrator stubbed in knowledge-base tests");
    }
  `,
  "mock://veris-kb/checks": `
    export async function reportAnalysisCheckRun() {
      return { ok: true, data: { checkRunId: 1, htmlUrl: null, conclusion: "success" } };
    }
    export async function updateCheckRunForOverride() {
      return { ok: true, data: { checkRunId: 1, htmlUrl: null, conclusion: "success" } };
    }
  `,
};

class FakeKbDb {
  tables: Record<string, Row[]> = {
    analyses: [],
    pull_requests: [],
    analysis_findings: [],
    analysis_changed_files: [],
    affected_areas: [],
    analysis_events: [],
    kb_failure_patterns: [],
    kb_finding_outcomes: [],
  };
  tableErrors: Record<string, DbError> = {};
  rpcResult: { data: unknown; error: DbError | null } = {
    data: [],
    error: null,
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
    this.rpcCalls.push({ fn, args: structuredClone(args) });
    return structuredClone(this.rpcResult);
  }
}

class FakeQueryBuilder {
  private readonly db: FakeKbDb;
  private readonly table: string;
  private mode: "select" | "insert" | "update" | "delete" = "select";
  private readonly filters: Array<(row: Row) => boolean> = [];
  private orderBy: { column: string; ascending: boolean } | null = null;
  private limitCount: number | null = null;
  private writePayload: Row[] = [];
  private updatePatch: Row | null = null;
  private executed: Promise<{
    data: Row[] | null;
    error: DbError | null;
  }> | null = null;

  constructor(db: FakeKbDb, table: string) {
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

  is(column: string, value: unknown) {
    this.filters.push((row) => (row[column] ?? null) === value);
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

  update(patch: Row) {
    this.mode = "update";
    this.updatePatch = patch;
    return this;
  }

  delete() {
    this.mode = "delete";
    return this;
  }

  private run(): Promise<{ data: Row[] | null; error: DbError | null }> {
    if (this.executed) return this.executed;

    this.executed = Promise.resolve().then(() => {
      const tableErr = this.db.tableErrors[this.table];
      if (tableErr) {
        return { data: null, error: { ...tableErr } };
      }

      const store = (this.db.tables[this.table] ??= []);
      const now = new Date().toISOString();

      if (this.mode === "insert") {
        const inserted: Row[] = [];
        for (const item of this.writePayload) {
          const row: Row = {
            id: this.db.nextId(this.table),
            created_at: now,
            updated_at: now,
            ...structuredClone(item),
          };
          store.push(row);
          inserted.push(structuredClone(row));
        }
        return { data: inserted, error: null };
      }

      if (this.mode === "update") {
        const updated: Row[] = [];
        for (const row of store) {
          if (this.filters.every((fn) => fn(row))) {
            Object.assign(row, structuredClone(this.updatePatch ?? {}), {
              updated_at: now,
            });
            updated.push(structuredClone(row));
          }
        }
        return { data: updated, error: null };
      }

      if (this.mode === "delete") {
        const remaining: Row[] = [];
        const deleted: Row[] = [];
        for (const row of store) {
          if (this.filters.every((fn) => fn(row))) {
            deleted.push(structuredClone(row));
          } else {
            remaining.push(row);
          }
        }
        this.db.tables[this.table] = remaining;
        return { data: deleted, error: null };
      }

      let rows = store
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

      if (this.limitCount != null) {
        rows = rows.slice(0, this.limitCount);
      }

      return { data: rows, error: null };
    });

    return this.executed;
  }

  async maybeSingle(): Promise<{ data: Row | null; error: DbError | null }> {
    const res = await this.run();
    if (res.error) return { data: null, error: res.error };
    return { data: res.data?.[0] ?? null, error: null };
  }

  async single(): Promise<{ data: Row | null; error: DbError | null }> {
    const res = await this.run();
    if (res.error) return { data: null, error: res.error };
    if (!res.data || res.data.length !== 1) {
      return { data: null, error: { message: "Expected single row" } };
    }
    return { data: res.data[0], error: null };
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

const OWNER_1 = "user-owner-1";
const OWNER_2 = "user-owner-2";
const OUTSIDER = "user-outsider";
const REPO_ID = "repo-1";
const PR_ID = "pr-1";
const ANALYSIS_ID = "analysis-1";
const OTHER_ANALYSIS_ID = "analysis-2";
const FINDING_ID = "finding-1";
const OTHER_FINDING_ID = "finding-other-analysis";

function seedCompletedAnalysis(db: FakeKbDb, ownerUserId = OWNER_1) {
  db.tables.pull_requests.push({
    id: PR_ID,
    repository_id: REPO_ID,
    head_sha: "abc123def456",
    repositories: {
      connected_by_user_id: ownerUserId,
    },
  });

  db.tables.analyses.push({
    id: ANALYSIS_ID,
    pull_request_id: PR_ID,
    analysis_version: 1,
    status: "completed",
    head_sha: "abc123def456",
    overall_status: "review_recommended",
    error_message: null,
    files_changed: 1,
    lines_added: 12,
    lines_deleted: 3,
    provider: "openrouter",
    model: "test-model",
    deterministic_result: null,
    context_stats: null,
    duration_ms: 42,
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

  db.tables.analysis_changed_files.push({
    id: "cf-1",
    analysis_id: ANALYSIS_ID,
    path: "src/app/api/x/route.ts",
    previous_path: null,
    status: "modified",
    additions: 12,
    deletions: 3,
    category: "authentication",
    is_binary: false,
    excluded_from_ai: false,
    exclude_reason: null,
    patch_excerpt: null,
  });

  db.tables.analysis_findings.push(
    {
      id: FINDING_ID,
      analysis_id: ANALYSIS_ID,
      category: "SECURITY",
      severity: "high",
      title: "Missing tenant authorization check",
      summary: "Route reads records without verifying repository ownership",
      explanation: "Admin client query lacks ownership guard",
      evidence: "src/app/api/x/route.ts",
      affected_files: ["src/app/api/x/route.ts"],
      confidence: 0.9,
      is_inference: false,
      sort_order: 0,
    },
    {
      id: OTHER_FINDING_ID,
      analysis_id: OTHER_ANALYSIS_ID,
      category: "DATABASE",
      severity: "medium",
      title: "Finding from another analysis",
      summary: "Belongs to analysis-2",
      explanation: "Belongs to analysis-2",
      evidence: "supabase/migrations/001.sql",
      affected_files: ["supabase/migrations/001.sql"],
      confidence: 0.7,
      is_inference: false,
      sort_order: 0,
    },
  );
}

describe("failure knowledge base service", () => {
  let hooks: RegisteredHooks | undefined;
  let recordFindingOutcome: typeof import("@/services/knowledge-base").recordFindingOutcome;
  let listFindingOutcomes: typeof import("@/services/knowledge-base").listFindingOutcomes;
  let predictFailureModesAdmin: typeof import("@/services/knowledge-base").predictFailureModesAdmin;
  let db: FakeKbDb;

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

    const kbMod = await import("@/services/knowledge-base");
    recordFindingOutcome = kbMod.recordFindingOutcome;
    listFindingOutcomes = kbMod.listFindingOutcomes;
    predictFailureModesAdmin = kbMod.predictFailureModesAdmin;
  });

  after(() => {
    hooks?.deregister?.();
    delete mockHost[MOCK_GLOBAL_KEY];
  });

  beforeEach(() => {
    db = new FakeKbDb();
    mockHost[MOCK_GLOBAL_KEY] = {
      createAdminClient: () => db,
      createServerClient: () => db,
    };
  });

  it("confirmed_issue creates a pattern and an outcome with snapshots", async () => {
    seedCompletedAnalysis(db, OWNER_1);

    const result = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "confirmed_issue",
      reason: "  Verified missing guard in prod route  ",
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.data.patternIds.length, 1);
    assert.equal(db.tables.kb_failure_patterns.length, 1);
    assert.equal(db.tables.kb_finding_outcomes.length, 1);

    const pattern = db.tables.kb_failure_patterns[0];
    assert.equal(pattern.repository_id, REPO_ID);
    assert.equal(pattern.path_glob, "src/app/api/x/**");
    assert.equal(pattern.file_category, "authentication");
    assert.equal(pattern.finding_category, "SECURITY");
    assert.equal(pattern.failure_mode, "Missing tenant authorization check");
    assert.equal(pattern.typical_severity, "high");
    assert.equal(pattern.occurrence_count, 1);
    assert.equal(pattern.source_analysis_id, ANALYSIS_ID);

    const outcome = db.tables.kb_finding_outcomes[0];
    assert.equal(outcome.id, result.data.outcomeId);
    assert.equal(outcome.repository_id, REPO_ID);
    assert.equal(outcome.pull_request_id, PR_ID);
    assert.equal(outcome.analysis_id, ANALYSIS_ID);
    assert.equal(outcome.finding_id, FINDING_ID);
    assert.equal(outcome.pattern_id, pattern.id);
    assert.equal(outcome.outcome, "confirmed_issue");
    assert.equal(outcome.source, "reviewer_label");
    assert.equal(outcome.reason, "Verified missing guard in prod route");
    assert.equal(outcome.reviewer_user_id, OWNER_1);
    assert.equal(outcome.finding_category, "SECURITY");
    assert.equal(outcome.finding_severity, "high");
    assert.equal(outcome.finding_title, "Missing tenant authorization check");
    assert.deepEqual(outcome.affected_paths, ["src/app/api/x/route.ts"]);

    const listed = await listFindingOutcomes(OWNER_1, ANALYSIS_ID);
    assert.equal(listed.ok, true);
    if (listed.ok) {
      assert.deepEqual(listed.data, { [FINDING_ID]: "confirmed_issue" });
    }
  });

  it("re-saving confirmed_issue by the same reviewer does not double count", async () => {
    seedCompletedAnalysis(db, OWNER_1);

    const first = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "confirmed_issue",
      reason: "First save",
    });
    assert.equal(first.ok, true);

    const second = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "confirmed_issue",
      reason: "Updated note",
    });
    assert.equal(second.ok, true);
    if (!first.ok || !second.ok) return;

    assert.equal(second.data.outcomeId, first.data.outcomeId);
    assert.equal(db.tables.kb_failure_patterns.length, 1);
    assert.equal(db.tables.kb_failure_patterns[0].occurrence_count, 1);
    assert.equal(db.tables.kb_finding_outcomes.length, 1);
    assert.equal(db.tables.kb_finding_outcomes[0].reason, "Updated note");
  });

  it("a second reviewer confirming increments occurrence_count", async () => {
    seedCompletedAnalysis(db, OWNER_1);

    const first = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "confirmed_issue",
    });
    assert.equal(first.ok, true);
    assert.equal(db.tables.kb_failure_patterns[0].occurrence_count, 1);

    // Authorize second reviewer on the repository and confirm the same finding
    (
      db.tables.pull_requests[0].repositories as {
        connected_by_user_id: string;
      }
    ).connected_by_user_id = OWNER_2;

    const second = await recordFindingOutcome({
      userId: OWNER_2,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "confirmed_issue",
    });
    assert.equal(second.ok, true);
    if (!first.ok || !second.ok) return;

    assert.equal(db.tables.kb_failure_patterns.length, 1);
    assert.equal(db.tables.kb_failure_patterns[0].occurrence_count, 2);
    assert.equal(db.tables.kb_finding_outcomes.length, 2);
    assert.notEqual(second.data.outcomeId, first.data.outcomeId);
  });

  it("false_positive does not create patterns, but links an existing pattern", async () => {
    seedCompletedAnalysis(db, OWNER_1);

    // First: false_positive when no pattern exists -> no pattern created
    const firstFp = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "false_positive",
      reason: "Guard exists in middleware",
    });
    assert.equal(firstFp.ok, true);
    if (!firstFp.ok) return;

    assert.equal(db.tables.kb_failure_patterns.length, 0);
    assert.deepEqual(firstFp.data.patternIds, []);
    assert.equal(db.tables.kb_finding_outcomes.length, 1);
    assert.equal(db.tables.kb_finding_outcomes[0].pattern_id, null);

    // Now create the pattern via confirmed_issue, then mark false_positive as a second reviewer
    const confirmed = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "confirmed_issue",
    });
    assert.equal(confirmed.ok, true);
    assert.equal(db.tables.kb_failure_patterns.length, 1);
    const createdPatternId = db.tables.kb_failure_patterns[0].id as string;

    (
      db.tables.pull_requests[0].repositories as {
        connected_by_user_id: string;
      }
    ).connected_by_user_id = OWNER_2;

    const linkedFp = await recordFindingOutcome({
      userId: OWNER_2,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "false_positive",
    });
    assert.equal(linkedFp.ok, true);
    if (!linkedFp.ok) return;

    assert.equal(db.tables.kb_failure_patterns.length, 1);
    assert.equal(db.tables.kb_failure_patterns[0].occurrence_count, 1);
    assert.deepEqual(linkedFp.data.patternIds, [createdPatternId]);
    const reviewer2Outcome = db.tables.kb_finding_outcomes.find(
      (o) => o.reviewer_user_id === OWNER_2,
    );
    assert.equal(reviewer2Outcome?.pattern_id, createdPatternId);
    assert.equal(reviewer2Outcome?.outcome, "false_positive");
  });

  it("flipping confirmed_issue -> false_positive decrements occurrence_count (never below 0), and flipping back increments again", async () => {
    seedCompletedAnalysis(db, OWNER_1);

    // 1. Confirm issue -> pattern created with occurrence_count = 1
    const confirmed = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "confirmed_issue",
    });
    assert.equal(confirmed.ok, true);
    assert.equal(db.tables.kb_failure_patterns.length, 1);
    assert.equal(db.tables.kb_failure_patterns[0].occurrence_count, 1);

    // 2. Flip to false_positive -> decrements occurrence_count to 0
    const flippedToFp = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "false_positive",
    });
    assert.equal(flippedToFp.ok, true);
    assert.equal(db.tables.kb_failure_patterns.length, 1);
    assert.equal(db.tables.kb_failure_patterns[0].occurrence_count, 0);
    assert.equal(db.tables.kb_finding_outcomes[0].outcome, "false_positive");

    // 3. Re-saving false_positive does not decrement again / never goes below 0
    const reSavedFp = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "false_positive",
    });
    assert.equal(reSavedFp.ok, true);
    assert.equal(db.tables.kb_failure_patterns[0].occurrence_count, 0);

    // 4. Flip back to confirmed_issue -> increments occurrence_count back to 1
    const flippedBack = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "confirmed_issue",
    });
    assert.equal(flippedBack.ok, true);
    assert.equal(db.tables.kb_failure_patterns[0].occurrence_count, 1);
    assert.equal(db.tables.kb_finding_outcomes[0].outcome, "confirmed_issue");

    // 5. Even if occurrence_count was already 0 before flipping away from confirmed, clamp at 0
    db.tables.kb_failure_patterns[0].occurrence_count = 0;
    const clamped = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "accepted",
    });
    assert.equal(clamped.ok, true);
    assert.equal(db.tables.kb_failure_patterns[0].occurrence_count, 0);
  });

  it("hydrates knowledgeBase.matches from analysis context_stats in getAnalysisDetail", async () => {
    seedCompletedAnalysis(db, OWNER_1);
    db.tables.analyses[0].context_stats = {
      knowledgeBase: {
        matches: [
          {
            patternId: "pat-1",
            pathGlob: "src/app/api/x/**",
            matchedPaths: ["src/app/api/x/route.ts"],
            findingCategory: "SECURITY",
            fileCategory: "authentication",
            riskArea: "tenant isolation",
            failureMode: "Missing tenant authorization check",
            typicalSeverity: "high",
            occurrenceCount: 3,
            confirmedCount: 2,
            falsePositiveCount: 1,
            likelihoodScore: 0.6,
          },
        ],
      },
    };

    const { getAnalysisDetail } = await import("@/services/analyses");
    const detail = await getAnalysisDetail(OWNER_1, ANALYSIS_ID, null);
    assert.equal(detail.ok, true);
    if (!detail.ok || !detail.data) return;

    assert.equal(detail.data.knowledgeBase?.matches.length, 1);
    assert.equal(
      detail.data.knowledgeBase?.matches[0].failureMode,
      "Missing tenant authorization check",
    );
    assert.equal(detail.data.knowledgeBase?.matches[0].occurrenceCount, 3);
    assert.equal(detail.data.knowledgeBase?.matches[0].likelihoodScore, 0.6);
  });

  it("rejects a finding belonging to another analysis with not_found", async () => {
    seedCompletedAnalysis(db, OWNER_1);

    const res = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: OTHER_FINDING_ID,
      outcome: "confirmed_issue",
    });

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "not_found");
    }
    assert.equal(db.tables.kb_failure_patterns.length, 0);
    assert.equal(db.tables.kb_finding_outcomes.length, 0);
  });

  it("rejects a user who does not own the repository without writing", async () => {
    seedCompletedAnalysis(db, OWNER_1);

    const res = await recordFindingOutcome({
      userId: OUTSIDER,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "confirmed_issue",
    });

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.code === "not_found" || res.code === "unauthorized");
    }
    assert.equal(db.tables.kb_failure_patterns.length, 0);
    assert.equal(db.tables.kb_finding_outcomes.length, 0);
  });

  it("returns kb_unavailable when migration 009 tables are missing", async () => {
    seedCompletedAnalysis(db, OWNER_1);
    db.tableErrors.kb_finding_outcomes = {
      code: "42P01",
      message: 'relation "public.kb_finding_outcomes" does not exist',
    };

    const recordRes = await recordFindingOutcome({
      userId: OWNER_1,
      analysisId: ANALYSIS_ID,
      findingId: FINDING_ID,
      outcome: "confirmed_issue",
    });

    assert.equal(recordRes.ok, false);
    if (!recordRes.ok) {
      assert.equal(recordRes.code, "kb_unavailable");
      assert.equal(
        recordRes.error,
        "Knowledge base migration 009 is not applied yet",
      );
    }

    const listRes = await listFindingOutcomes(OWNER_1, ANALYSIS_ID);
    assert.equal(listRes.ok, true);
    if (listRes.ok) {
      assert.deepEqual(listRes.data, {});
    }
  });

  it("predictFailureModesAdmin maps RPC rows and returns [] on RPC error", async () => {
    db.rpcResult = {
      data: [
        {
          pattern_id: "pat-1",
          path_glob: "src/app/api/x/**",
          matched_paths: ["src/app/api/x/route.ts"],
          finding_category: "SECURITY",
          file_category: "authentication",
          risk_area: "tenant isolation",
          failure_mode: "Missing tenant authorization check",
          typical_severity: "high",
          occurrence_count: 3,
          confirmed_count: 2,
          false_positive_count: 1,
          overridden_count: 0,
          accepted_count: 0,
          confirmation_rate: 0.667,
          likelihood_score: 0.6,
        },
      ],
      error: null,
    };

    const matches = await predictFailureModesAdmin(REPO_ID, [
      "src/app/api/x/route.ts",
    ]);

    assert.equal(db.rpcCalls.length, 1);
    assert.equal(db.rpcCalls[0].fn, "kb_predict_failure_modes");
    assert.deepEqual(db.rpcCalls[0].args, {
      p_repository_id: REPO_ID,
      p_paths: ["src/app/api/x/route.ts"],
      p_min_occurrences: 1,
      p_limit: 20,
    });
    assert.deepEqual(matches, [
      {
        patternId: "pat-1",
        pathGlob: "src/app/api/x/**",
        matchedPaths: ["src/app/api/x/route.ts"],
        findingCategory: "SECURITY",
        fileCategory: "authentication",
        riskArea: "tenant isolation",
        failureMode: "Missing tenant authorization check",
        typicalSeverity: "high",
        occurrenceCount: 3,
        confirmedCount: 2,
        falsePositiveCount: 1,
        likelihoodScore: 0.6,
      },
    ]);

    // Fail-soft on RPC error
    db.rpcResult = {
      data: null,
      error: {
        code: "PGRST202",
        message: "Could not find the function public.kb_predict_failure_modes",
      },
    };
    const onError = await predictFailureModesAdmin(REPO_ID, [
      "src/app/api/x/route.ts",
    ]);
    assert.deepEqual(onError, []);

    // Empty paths does not call RPC
    const callsBefore = db.rpcCalls.length;
    const onEmpty = await predictFailureModesAdmin(REPO_ID, []);
    assert.deepEqual(onEmpty, []);
    assert.equal(db.rpcCalls.length, callsBefore);
  });
});

describe("buildPersistedContextStats knowledgeBase field", () => {
  const baseInput = {
    contextStats: {
      filesChanged: 1,
      linesAdded: 5,
      linesDeleted: 2,
      filesIncludedInAi: 1,
      filesExcludedFromAi: 0,
      truncatedPatches: false,
    },
    baseSha: "base-sha",
    headSha: "head-sha",
    intentScope: { taskSummary: "test" } as IntentScopeResult,
    decisionEngine: { finalDecision: "LOW" } as DecisionEngineResult,
    impact: {
      impactClassification: "LOW",
      confidence: 0.8,
      explanation: "Localized",
      directDependencyCount: 0,
      totalDependencyCount: 0,
      affectedRoutes: [],
      affectedAreas: [],
      graphMeta: {
        scannedFiles: 1,
        parsedFiles: 1,
        truncated: false,
        fetchErrors: 0,
      },
      impactGraph: null,
    } as unknown as ImpactAnalysisResult,
  };

  it("omits knowledgeBase when absent and includes capped matches when given", () => {
    const withoutKb = buildPersistedContextStats(baseInput);
    assert.equal("knowledgeBase" in withoutKb, false);

    const manyMatches: KbPredictedFailureMode[] = Array.from(
      { length: 25 },
      (_, idx) => ({
        patternId: `pat-${idx}`,
        pathGlob: `src/mod-${idx}/**`,
        matchedPaths: Array.from(
          { length: 15 },
          (_, pIdx) => `src/mod-${idx}/file-${pIdx}.ts`,
        ),
        findingCategory: "SECURITY",
        fileCategory: "backend",
        riskArea: null,
        failureMode: `Failure mode ${idx}`,
        typicalSeverity: "high",
        occurrenceCount: idx + 1,
        confirmedCount: 1,
        falsePositiveCount: 0,
        likelihoodScore: 0.667,
      }),
    );

    const withKb = buildPersistedContextStats({
      ...baseInput,
      knowledgeBase: { matches: manyMatches },
    });

    assert.equal("knowledgeBase" in withKb, true);
    const kb = withKb.knowledgeBase as { matches: KbPredictedFailureMode[] };
    assert.equal(kb.matches.length, 20);
    assert.equal(kb.matches[0].patternId, "pat-0");
    assert.equal(kb.matches[0].matchedPaths.length, 10);
  });
});
