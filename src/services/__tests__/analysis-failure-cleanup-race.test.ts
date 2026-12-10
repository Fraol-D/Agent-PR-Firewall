/**
 * Regression tests for the post-commit failure cleanup race in
 * `src/services/analyses.ts`.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/services/__tests__/analysis-failure-cleanup-race.test.ts
 */

import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// Node 24 provides registerHooks. @types/node 20 does not declare it.
const registerHooks = (
  nodeModule as unknown as {
    registerHooks: (hooks: {
      resolve: (
        specifier: string,
        context: unknown,
        nextResolve: (specifier: string, context: unknown) => unknown,
      ) => { url: string; shortCircuit: true } | unknown;
    }) => void;
  }
).registerHooks;

import { analyzeImpact } from "@/lib/analysis/impact";
import type { ChangedFileEvidence } from "@/lib/analysis/types";
import {
  createFakeClient,
  failAnalysesUpdate,
  getStore,
  resetStore,
  setRpcError,
  setRpcHandler,
} from "./helpers/fake-supabase.mjs";
import { setOrchestratorHandler } from "./helpers/mock-orchestrator.mjs";

const helpersDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "helpers",
);
const mocks: Record<string, string> = {
  "@/lib/supabase/server": "mock-supabase-server.mjs",
  "@/lib/supabase/admin": "mock-supabase-admin.mjs",
  "@/lib/analysis/orchestrator": "mock-orchestrator.mjs",
  "@/services/checks": "mock-checks.mjs",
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

const USER_ID = "user-race-1";
const PR_ID = "pr-race-1";
const ANALYSIS_ID = "analysis-race-1";
const HEAD_SHA = "abc123def4567890abc123def4567890abc12345";

type AnalysesModule = typeof import("@/services/analyses");

let startPullRequestAnalysis: AnalysesModule["startPullRequestAnalysis"];
let executeAnalysisJob: AnalysesModule["executeAnalysisJob"];
let failAnalysisWithCleanup: AnalysesModule["failAnalysisWithCleanup"];
let persistCompletedAnalysis: AnalysesModule["persistCompletedAnalysis"];
let getAnalysisDetail: AnalysesModule["getAnalysisDetail"];
let loadedPromise: Promise<void> | null = null;

function loadAnalysesService(): Promise<void> {
  loadedPromise ??= import("@/services/analyses").then((mod) => {
    startPullRequestAnalysis = mod.startPullRequestAnalysis;
    executeAnalysisJob = mod.executeAnalysisJob;
    failAnalysisWithCleanup = mod.failAnalysisWithCleanup;
    persistCompletedAnalysis = mod.persistCompletedAnalysis;
    getAnalysisDetail = mod.getAnalysisDetail;
  });
  return loadedPromise;
}

const sampleChangedFile: ChangedFileEvidence = {
  path: "src/auth/token.ts",
  previousPath: null,
  status: "modified",
  additions: 14,
  deletions: 3,
  category: "backend",
  isBinary: false,
  excludedFromAi: false,
  excludeReason: null,
  patchExcerpt: "+ export function verifyToken(token: string) { return true; }",
};

async function buildSampleOrchestratorResult(headSha = HEAD_SHA) {
  const impact = await analyzeImpact({
    owner: "acme",
    repo: "veris",
    installationId: 42,
    headSha,
    changedFiles: [sampleChangedFile],
    prefetchedSources: new Map([
      [
        "src/auth/token.ts",
        "export function verifyToken(token: string) { return Boolean(token); }\n",
      ],
      [
        "src/app/api/login/route.ts",
        "import { verifyToken } from '@/auth/token';\nexport function POST() { return verifyToken('x'); }\n",
      ],
    ]),
  });

  return {
    baseSha: "base-sha-000",
    headSha,
    context: {
      stats: {
        filesChanged: 1,
        linesAdded: 14,
        linesDeleted: 3,
        filesIncludedInAi: 1,
        filesExcludedFromAi: 0,
        truncatedPatches: false,
      },
    },
    deterministic: {
      changedFiles: [sampleChangedFile],
      filesChanged: 1,
      linesAdded: 14,
      linesDeleted: 3,
      sensitiveAreas: ["Authentication"],
    },
    ai: {
      summary: "Authentication token verification updated with findings.",
      overallStatus: "review_recommended" as const,
      provider: "openrouter",
      model: "anthropic/claude-3.7-sonnet",
      findings: [
        {
          category: "SECURITY",
          severity: "high",
          title: "Token verification accepts any non-empty token",
          summary: "Signature verification is bypassed.",
          explanation: "verifyToken returns true without checking signature.",
          evidence: "return Boolean(token);",
          affectedFiles: ["src/auth/token.ts"],
          confidence: 0.92,
          isInference: false,
        },
      ],
    },
    intentScope: {
      scopeMatch: "matches",
      scopeScore: 88,
      scopeClassificationDb: "HIGH_COMPLIANCE",
      taskSummary: "Update auth token handler",
      scopeMatchReason: "Touches auth module as described",
      classification: "feature",
      coverage: "high",
      taskSources: [{ type: "pr_title", excerpt: "Update auth token handler" }],
    },
    risk: {
      riskClassification: "HIGH" as const,
      riskScore: 68,
      factors: [
        {
          category: "SECURITY",
          severity: "high",
          scoreContribution: 35,
          title: "Token verification accepts any non-empty token",
          description: "verifyToken returns true without checking signature.",
          sourceFile: "src/auth/token.ts",
          metadata: { rule: "auth-bypass" },
        },
      ],
    },
    impact,
    finalDecision: {
      finalDecision: "REVIEW_REQUIRED" as const,
      impactClassification: impact.impactClassification,
      reasons: [
        {
          source: "risk_factor",
          message: "Token verification accepts any non-empty token",
        },
      ],
    },
    affectedAreas: [
      {
        filePath: "src/auth/token.ts",
        affectedArea: "Authentication",
        impactType: "direct",
        confidence: 0.9,
        explanation: "Direct change to authentication verification",
      },
    ],
  };
}

function defaultJob(analysisId = ANALYSIS_ID) {
  return {
    analysisId,
    pullRequestId: PR_ID,
    headSha: HEAD_SHA,
    pullNumber: 17,
    title: "Update auth token handler",
    description: "Refactors token check",
    authorLogin: "agent-bot",
    sourceBranch: "feat/auth-token",
    targetBranch: "main",
    htmlUrl: "https://github.com/acme/veris/pull/17",
    owner: "acme",
    name: "veris",
    fullName: "acme/veris",
    defaultBranch: "main",
    installationId: 42,
  };
}

type StoreShape = {
  pull_requests: Array<Record<string, unknown>>;
  analyses: Array<Record<string, unknown>>;
  analysis_changed_files: Array<Record<string, unknown>>;
  analysis_findings: Array<Record<string, unknown>>;
  risk_factors: Array<Record<string, unknown>>;
  affected_areas: Array<Record<string, unknown>>;
  analysis_events: Array<Record<string, unknown>>;
  tasks: Array<Record<string, unknown>>;
  github_installations: Array<Record<string, unknown>>;
};

function store(): StoreShape {
  return getStore() as unknown as StoreShape;
}

function seedPullRequestAndAnalysis(options?: {
  status?: "pending" | "running" | "completed" | "failed";
  headSha?: string;
  withChildren?: boolean;
}) {
  resetStore();
  setOrchestratorHandler(null);
  const s = store();

  s.github_installations.push({
    id: "inst-race-1",
    installation_id: 42,
    connected_by_user_id: USER_ID,
    status: "active",
    account_login: "acme",
    account_type: "User",
    account_id: 4200,
  });

  s.pull_requests.push({
    id: PR_ID,
    number: 17,
    title: "Update auth token handler",
    description: "Refactors token check",
    author_login: "agent-bot",
    source_branch: "feat/auth-token",
    target_branch: "main",
    html_url: "https://github.com/acme/veris/pull/17",
    head_sha: options?.headSha ?? HEAD_SHA,
    repositories: {
      id: "repo-race-1",
      owner: "acme",
      name: "veris",
      full_name: "acme/veris",
      default_branch: "main",
      installation_id: "inst-race-1",
      github_installation_id: 42,
      connected_by_user_id: USER_ID,
      connection_status: "connected",
    },
  });

  const status = options?.status ?? "running";
  s.analyses.push({
    id: ANALYSIS_ID,
    pull_request_id: PR_ID,
    analysis_version: 1,
    status,
    head_sha: options?.headSha ?? HEAD_SHA,
    overall_status: status === "completed" ? "review_recommended" : null,
    summary:
      status === "completed"
        ? "Authentication token verification updated with findings."
        : null,
    error_message: null,
    files_changed: status === "completed" ? 1 : null,
    lines_added: status === "completed" ? 14 : null,
    lines_deleted: status === "completed" ? 3 : null,
    provider: status === "completed" ? "openrouter" : null,
    model: status === "completed" ? "anthropic/claude-3.7-sonnet" : null,
    deterministic_result: null,
    context_stats: status === "completed" ? { committed: true } : null,
    duration_ms: status === "completed" ? 120 : null,
    risk_score: status === "completed" ? 68 : null,
    risk_classification: status === "completed" ? "HIGH" : null,
    scope_score: status === "completed" ? 88 : null,
    scope_classification: status === "completed" ? "HIGH_COMPLIANCE" : null,
    impact_classification: status === "completed" ? "MEDIUM" : null,
    final_decision: status === "completed" ? "REVIEW_REQUIRED" : null,
    started_at: new Date().toISOString(),
    completed_at: status === "completed" ? new Date().toISOString() : null,
    created_at: new Date().toISOString(),
  });

  if (options?.withChildren) {
    s.analysis_changed_files.push({
      id: "cf-1",
      analysis_id: ANALYSIS_ID,
      path: "src/auth/token.ts",
      previous_path: null,
      status: "modified",
      additions: 14,
      deletions: 3,
      category: "backend",
      is_binary: false,
      excluded_from_ai: false,
      exclude_reason: null,
      patch_excerpt: "+ verifyToken",
    });
    s.analysis_findings.push({
      id: "finding-1",
      analysis_id: ANALYSIS_ID,
      category: "SECURITY",
      severity: "high",
      title: "Token verification accepts any non-empty token",
      summary: "Signature verification is bypassed.",
      explanation: "verifyToken returns true without checking signature.",
      evidence: "return Boolean(token);",
      affected_files: ["src/auth/token.ts"],
      confidence: 0.92,
      is_inference: false,
      sort_order: 0,
    });
    s.risk_factors.push({
      id: "rf-1",
      analysis_id: ANALYSIS_ID,
      category: "SECURITY",
      severity: "high",
      score_contribution: 35,
      title: "Token verification accepts any non-empty token",
      description: "verifyToken returns true without checking signature.",
      source_file: "src/auth/token.ts",
      metadata: { rule: "auth-bypass" },
    });
    s.affected_areas.push({
      id: "aa-1",
      analysis_id: ANALYSIS_ID,
      file_path: "src/auth/token.ts",
      affected_area: "Authentication",
      impact_type: "direct",
      confidence: 0.9,
      explanation: "Direct change to authentication verification",
    });
  }
}

/**
 * Mirrors PostgreSQL `public.complete_analysis_atomic` (migration 006):
 * - Verifies parent row matches id, pull_request_id, head_sha, and status IN ('pending', 'running').
 * - Replaces all 4 child tables for p_analysis_id.
 * - Optional async hook `beforeFinalUpdate` to deterministically test concurrent
 *   status transitions while the RPC transaction is in flight.
 * - Re-verifies parent row status IN ('pending', 'running') on the final UPDATE;
 *   if not found, atomically rolls back all child deletions/insertions and raises
 *   `analysis_update_failed`.
 * - Commits parent row status = 'completed' and inserts `analysis_completed` event.
 * - Optional `postCommitError` or `postCommitThrow` to simulate a lost database
 *   response after the transaction has committed in PostgreSQL.
 */
function installTransactionalAtomicRpc(options?: {
  beforeFinalUpdate?: () => Promise<void> | void;
  postCommitError?: string | null;
  postCommitThrow?: Error | null;
}) {
  setRpcHandler(
    async (
      fn: string,
      args: Record<string, unknown>,
      tables: StoreShape,
    ) => {
      assert.equal(fn, "complete_analysis_atomic");
      const analysisId = String(args.p_analysis_id);
      const pullRequestId = String(args.p_pull_request_id);
      const headSha = String(args.p_head_sha);

      const eligible = tables.analyses.find(
        (a) =>
          a.id === analysisId &&
          a.pull_request_id === pullRequestId &&
          a.head_sha === headSha &&
          (a.status === "pending" || a.status === "running"),
      );
      if (!eligible) {
        return { data: null, error: { message: "analysis_not_completable" } };
      }

      // Stage replacement child rows in the transaction's uncommitted workspace.
      // Under PostgreSQL READ COMMITTED isolation, uncommitted deletes/inserts
      // inside complete_analysis_atomic are only applied to committed storage
      // if the final guarded UPDATE on public.analyses succeeds; if that UPDATE
      // matches 0 rows and raises analysis_update_failed, the transaction rolls
      // back and none of its staged child mutations commit.
      const stagedChangedFiles: Array<Record<string, unknown>> = [];
      const changedFiles = (args.p_changed_files as Array<Record<string, unknown>>) ?? [];
      for (const f of changedFiles) {
        stagedChangedFiles.push({
          id: `cf-${tables.analysis_changed_files.length + stagedChangedFiles.length + 1}`,
          analysis_id: analysisId,
          path: f.path,
          previous_path: f.previous_path || null,
          status: f.status,
          additions: f.additions ?? 0,
          deletions: f.deletions ?? 0,
          category: f.category ?? "unknown",
          is_binary: Boolean(f.is_binary),
          excluded_from_ai: Boolean(f.excluded_from_ai),
          exclude_reason: f.exclude_reason || null,
          patch_excerpt: f.patch_excerpt || null,
        });
      }

      const stagedFindings: Array<Record<string, unknown>> = [];
      const findings = (args.p_findings as Array<Record<string, unknown>>) ?? [];
      for (const f of findings) {
        stagedFindings.push({
          id: `finding-${tables.analysis_findings.length + stagedFindings.length + 1}`,
          analysis_id: analysisId,
          category: f.category,
          severity: f.severity,
          title: f.title,
          summary: f.summary,
          explanation: f.explanation,
          evidence: f.evidence || null,
          affected_files: f.affected_files ?? [],
          confidence: f.confidence ?? null,
          is_inference: f.is_inference ?? true,
          sort_order: f.sort_order ?? 0,
        });
      }

      const stagedRiskFactors: Array<Record<string, unknown>> = [];
      const riskFactors = (args.p_risk_factors as Array<Record<string, unknown>>) ?? [];
      for (const r of riskFactors) {
        stagedRiskFactors.push({
          id: `rf-${tables.risk_factors.length + stagedRiskFactors.length + 1}`,
          analysis_id: analysisId,
          category: r.category,
          severity: r.severity,
          score_contribution: r.score_contribution ?? 0,
          title: r.title,
          description: r.description,
          source_file: r.source_file || null,
          metadata: r.metadata ?? {},
        });
      }

      const stagedAffectedAreas: Array<Record<string, unknown>> = [];
      const affectedAreas = (args.p_affected_areas as Array<Record<string, unknown>>) ?? [];
      for (const a of affectedAreas) {
        stagedAffectedAreas.push({
          id: `aa-${tables.affected_areas.length + stagedAffectedAreas.length + 1}`,
          analysis_id: analysisId,
          file_path: a.file_path,
          affected_area: a.affected_area,
          impact_type: a.impact_type,
          confidence: a.confidence ?? null,
          explanation: a.explanation || null,
        });
      }

      if (options?.beforeFinalUpdate) {
        await options.beforeFinalUpdate();
      }

      const target = tables.analyses.find(
        (a) =>
          a.id === analysisId &&
          a.pull_request_id === pullRequestId &&
          a.head_sha === headSha &&
          (a.status === "pending" || a.status === "running"),
      );

      if (!target) {
        return { data: null, error: { message: "analysis_update_failed" } };
      }

      // Commit staged child replacements and parent update atomically
      tables.analysis_changed_files = tables.analysis_changed_files
        .filter((row) => row.analysis_id !== analysisId)
        .concat(stagedChangedFiles);
      tables.analysis_findings = tables.analysis_findings
        .filter((row) => row.analysis_id !== analysisId)
        .concat(stagedFindings);
      tables.risk_factors = tables.risk_factors
        .filter((row) => row.analysis_id !== analysisId)
        .concat(stagedRiskFactors);
      tables.affected_areas = tables.affected_areas
        .filter((row) => row.analysis_id !== analysisId)
        .concat(stagedAffectedAreas);

      Object.assign(target, {
        status: "completed",
        completed_at: new Date().toISOString(),
        duration_ms: args.p_duration_ms,
        summary: args.p_summary,
        overall_status: args.p_overall_status,
        files_changed: args.p_files_changed,
        lines_added: args.p_lines_added,
        lines_deleted: args.p_lines_deleted,
        provider: args.p_provider,
        model: args.p_model,
        deterministic_result: args.p_deterministic_result,
        context_stats: args.p_context_stats,
        error_message: null,
        risk_classification: args.p_risk_classification,
        risk_score: args.p_risk_score ?? target.risk_score,
        scope_score: args.p_scope_score ?? target.scope_score,
        scope_classification:
          args.p_scope_classification ?? target.scope_classification,
        impact_classification:
          args.p_impact_classification ?? target.impact_classification,
        final_decision: args.p_final_decision ?? target.final_decision,
      });

      tables.analysis_events.push({
        id: `evt-${tables.analysis_events.length + 1}`,
        analysis_id: analysisId,
        pull_request_id: pullRequestId,
        event_type: "analysis_completed",
        message: args.p_event_message,
        metadata: args.p_event_metadata ?? {},
        created_at: new Date().toISOString(),
      });

      if (options?.postCommitThrow) {
        throw options.postCommitThrow;
      }
      if (options?.postCommitError) {
        return { data: null, error: { message: options.postCommitError } };
      }

      return { data: null, error: null };
    },
  );
}

describe("1. Normal analysis failure transitions to failed and cleans up children", () => {
  test("orchestrator failure transitions running analysis to failed, deletes partial children, and records analysis_failed event", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "pending", withChildren: true });

    // Seed a child row belonging to a different analysis to verify scoped deletion
    store().analysis_findings.push({
      id: "other-finding",
      analysis_id: "other-analysis-id",
      category: "SECURITY",
      severity: "low",
      title: "Unrelated finding",
    });

    setOrchestratorHandler(async () => {
      throw new Error("OpenRouter upstream timeout after 30s");
    });

    await executeAnalysisJob(defaultJob());

    const row = store().analyses[0];
    assert.equal(row.status, "failed");
    assert.match(String(row.error_message), /OpenRouter upstream timeout/);
    assert.ok(typeof row.completed_at === "string" && row.completed_at.length > 0);
    assert.ok(typeof row.duration_ms === "number" && row.duration_ms >= 0);

    // All 4 child tables for ANALYSIS_ID must be cleaned up
    assert.equal(
      store().analysis_changed_files.filter((r) => r.analysis_id === ANALYSIS_ID)
        .length,
      0,
    );
    assert.equal(
      store().analysis_findings.filter((r) => r.analysis_id === ANALYSIS_ID)
        .length,
      0,
    );
    assert.equal(
      store().risk_factors.filter((r) => r.analysis_id === ANALYSIS_ID).length,
      0,
    );
    assert.equal(
      store().affected_areas.filter((r) => r.analysis_id === ANALYSIS_ID).length,
      0,
    );

    // Other analysis children remain untouched
    assert.equal(
      store().analysis_findings.filter(
        (r) => r.analysis_id === "other-analysis-id",
      ).length,
      1,
    );

    const failedEvents = store().analysis_events.filter(
      (e) => e.analysis_id === ANALYSIS_ID && e.event_type === "analysis_failed",
    );
    assert.equal(failedEvents.length, 1);
    assert.match(String(failedEvents[0].message), /OpenRouter upstream timeout/);
  });

  test("pre-commit database error in complete_analysis_atomic marks analysis failed and cleans up pre-existing children", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "pending", withChildren: true });

    const sampleResult = await buildSampleOrchestratorResult();
    setOrchestratorHandler(async () => sampleResult);
    setRpcError("deadlock detected while locking table analysis_findings");

    await executeAnalysisJob(defaultJob());

    const row = store().analyses[0];
    assert.equal(row.status, "failed");
    assert.match(
      String(row.error_message),
      /Atomic persistence failed: deadlock detected/,
    );
    assert.equal(store().analysis_changed_files.length, 0);
    assert.equal(store().analysis_findings.length, 0);
    assert.equal(store().risk_factors.length, 0);
    assert.equal(store().affected_areas.length, 0);
    assert.equal(
      store().analysis_events.some((e) => e.event_type === "analysis_failed"),
      true,
    );
  });

  test("retry via startPullRequestAnalysis after a failed analysis creates a new version and succeeds", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "pending", withChildren: false });

    // First run fails
    setOrchestratorHandler(async () => {
      throw new Error("Temporary GitHub API 503");
    });
    await executeAnalysisJob(defaultJob());
    assert.equal(store().analyses[0].status, "failed");

    // Retry via startPullRequestAnalysis creates analysis_version 2 and completes
    const sampleResult = await buildSampleOrchestratorResult();
    setOrchestratorHandler(async () => sampleResult);
    installTransactionalAtomicRpc();

    const retryRes = await startPullRequestAnalysis({
      userId: USER_ID,
      pullRequestId: PR_ID,
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.ok && retryRes.data.reused, false);
    assert.equal(store().analyses.length, 2);

    const v2 = store().analyses[1];
    assert.equal(v2.analysis_version, 2);
    assert.equal(v2.status, "completed");
    assert.equal(v2.error_message, null);
    assert.equal(
      store().analysis_findings.filter((f) => f.analysis_id === v2.id).length,
      1,
    );
  });
});

describe("2. A completed analysis is not changed to failed by a later cleanup attempt", () => {
  test("failAnalysisWithCleanup on a completed analysis is a no-op and preserves parent fields and all child rows", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "completed", withChildren: true });
    store().analysis_events.push({
      id: "evt-completed-1",
      analysis_id: ANALYSIS_ID,
      pull_request_id: PR_ID,
      event_type: "analysis_completed",
      message: "Completed",
    });

    const beforeParent = JSON.parse(JSON.stringify(store().analyses[0]));

    const transitioned = await failAnalysisWithCleanup(
      createFakeClient() as never,
      {
        analysisId: ANALYSIS_ID,
        pullRequestId: PR_ID,
        headSha: HEAD_SHA,
        durationMs: 999,
        message: "Late failure handler must not overwrite completed analysis",
      },
    );

    assert.equal(transitioned, false);
    assert.deepEqual(store().analyses[0], beforeParent);
    assert.equal(store().analyses[0].status, "completed");
    assert.equal(store().analyses[0].error_message, null);

    // Every committed child record must still be present
    assert.equal(store().analysis_changed_files.length, 1);
    assert.equal(store().analysis_findings.length, 1);
    assert.equal(store().risk_factors.length, 1);
    assert.equal(store().affected_areas.length, 1);

    // No analysis_failed event may be emitted
    assert.equal(
      store().analysis_events.some((e) => e.event_type === "analysis_failed"),
      false,
    );
    assert.equal(store().analysis_events.length, 1);
  });

  test("late executeAnalysisJob invocation on an already-completed analysis does not downgrade status or delete children", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "completed", withChildren: true });

    let orchestratorCalled = false;
    setOrchestratorHandler(async () => {
      orchestratorCalled = true;
      throw new Error("Should not run on an already-completed analysis");
    });

    await executeAnalysisJob(defaultJob());

    assert.equal(orchestratorCalled, false);
    assert.equal(store().analyses[0].status, "completed");
    assert.equal(store().analyses[0].error_message, null);
    assert.equal(store().analysis_changed_files.length, 1);
    assert.equal(store().analysis_findings.length, 1);
    assert.equal(store().risk_factors.length, 1);
    assert.equal(store().affected_areas.length, 1);
    assert.equal(
      store().analysis_events.some((e) => e.event_type === "analysis_failed"),
      false,
    );
  });

  test("if the guarded failure status update itself errors, child records are not deleted", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "running", withChildren: true });
    failAnalysesUpdate("database connection lost during failure update");

    const transitioned = await failAnalysisWithCleanup(
      createFakeClient() as never,
      {
        analysisId: ANALYSIS_ID,
        pullRequestId: PR_ID,
        headSha: HEAD_SHA,
        durationMs: 50,
        message: "Job error",
      },
    );

    assert.equal(transitioned, false);
    assert.equal(store().analyses[0].status, "running");
    assert.equal(store().analysis_changed_files.length, 1);
    assert.equal(store().analysis_findings.length, 1);
    assert.equal(store().risk_factors.length, 1);
    assert.equal(store().affected_areas.length, 1);
    assert.equal(store().analysis_events.length, 0);
  });
});

describe("3. Simulated post-commit RPC response failure preserves committed analysis and child records", () => {
  test("post-commit RPC error object ({ error }) does not delete committed findings or mark analysis as failed", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "pending", withChildren: false });

    const sampleResult = await buildSampleOrchestratorResult();
    setOrchestratorHandler(async () => sampleResult);
    installTransactionalAtomicRpc({
      postCommitError: "connection reset by peer after transaction commit",
    });

    await executeAnalysisJob(defaultJob());

    const row = store().analyses[0];
    assert.equal(row.status, "completed");
    assert.equal(row.error_message, null);
    assert.equal(row.final_decision, "REVIEW_REQUIRED");
    assert.equal(row.risk_score, 68);
    assert.equal(row.risk_classification, "HIGH");
    assert.equal(row.scope_score, 88);
    assert.equal(row.scope_classification, "HIGH_COMPLIANCE");

    // All committed child rows must be intact
    assert.equal(store().analysis_changed_files.length, 1);
    assert.equal(
      store().analysis_changed_files[0].path,
      "src/auth/token.ts",
    );
    assert.equal(store().analysis_findings.length, 1);
    assert.equal(
      store().analysis_findings[0].title,
      "Token verification accepts any non-empty token",
    );
    assert.equal(store().risk_factors.length, 1);
    assert.equal(
      store().risk_factors[0].title,
      "Token verification accepts any non-empty token",
    );
    assert.equal(store().affected_areas.length, 1);
    assert.equal(
      store().affected_areas[0].affected_area,
      "Authentication",
    );

    // Only analysis_completed event exists; no analysis_failed event was written
    const eventTypes = store().analysis_events.map((e) => e.event_type);
    assert.deepEqual(eventTypes, ["analysis_completed"]);

    // Full detail hydration succeeds with all committed findings and impact graph
    const detail = await getAnalysisDetail(USER_ID, ANALYSIS_ID, HEAD_SHA);
    assert.equal(detail.ok, true);
    assert.ok(detail.ok && detail.data);
    assert.equal(detail.data.status, "completed");
    assert.equal(detail.data.findings.length, 1);
    assert.equal(detail.data.changedFiles.length, 1);
    assert.equal(detail.data.affectedAreas.length, 1);
    assert.equal(detail.data.finalDecision, "REVIEW_REQUIRED");
    assert.ok(detail.data.impactGraph);

    // Subsequent startPullRequestAnalysis reuses the completed analysis
    const reuseRes = await startPullRequestAnalysis({
      userId: USER_ID,
      pullRequestId: PR_ID,
      force: false,
    });
    assert.equal(reuseRes.ok, true);
    assert.deepEqual(reuseRes.ok ? reuseRes.data : null, {
      analysisId: ANALYSIS_ID,
      reused: true,
    });
  });

  test("post-commit thrown RPC exception (rejected promise) does not destroy committed findings or mark analysis as failed", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "pending", withChildren: false });

    const sampleResult = await buildSampleOrchestratorResult();
    setOrchestratorHandler(async () => sampleResult);
    installTransactionalAtomicRpc({
      postCommitThrow: new TypeError("fetch failed: socket hang up"),
    });

    await executeAnalysisJob(defaultJob());

    const row = store().analyses[0];
    assert.equal(row.status, "completed");
    assert.equal(row.error_message, null);
    assert.equal(row.final_decision, "REVIEW_REQUIRED");
    assert.equal(store().analysis_changed_files.length, 1);
    assert.equal(store().analysis_findings.length, 1);
    assert.equal(store().risk_factors.length, 1);
    assert.equal(store().affected_areas.length, 1);
    assert.equal(
      store().analysis_events.some((e) => e.event_type === "analysis_failed"),
      false,
    );
  });
});

describe("4. Concurrent completion and failure cleanup cannot leave inconsistent parent/child state", () => {
  test("when completion commits first, concurrent failure cleanup does not overwrite status or delete committed children", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "running", withChildren: false });

    const sampleResult = await buildSampleOrchestratorResult();
    installTransactionalAtomicRpc();

    const admin = createFakeClient() as never;
    const job = {
      analysisId: ANALYSIS_ID,
      pullRequestId: PR_ID,
      headSha: HEAD_SHA,
    };

    const [, failureTransitioned] = await Promise.all([
      persistCompletedAnalysis(admin, job, sampleResult as never, 95),
      failAnalysisWithCleanup(admin, {
        analysisId: ANALYSIS_ID,
        pullRequestId: PR_ID,
        headSha: HEAD_SHA,
        durationMs: 100,
        message: "Competing failure handler lost the race",
      }),
    ]);

    assert.equal(failureTransitioned, false);
    const row = store().analyses[0];
    assert.equal(row.status, "completed");
    assert.equal(row.error_message, null);
    assert.equal(row.final_decision, "REVIEW_REQUIRED");
    assert.equal(store().analysis_changed_files.length, 1);
    assert.equal(store().analysis_findings.length, 1);
    assert.equal(store().risk_factors.length, 1);
    assert.equal(store().affected_areas.length, 1);
    assert.deepEqual(
      store().analysis_events.map((e) => e.event_type),
      ["analysis_completed"],
    );
  });

  test("when failure cleanup transitions status to failed while complete_analysis_atomic is in flight, the RPC aborts and rolls back and no child rows remain", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "running", withChildren: true });

    const sampleResult = await buildSampleOrchestratorResult();
    const admin = createFakeClient() as never;

    let failureTransitioned = false;
    installTransactionalAtomicRpc({
      beforeFinalUpdate: async () => {
        // At this point complete_analysis_atomic has passed its initial status
        // check and inserted replacement child rows, but has not yet executed
        // its final guarded UPDATE on analyses. Concurrently, failure cleanup
        // transitions analyses.status from 'running' to 'failed' and cleans up.
        failureTransitioned = await failAnalysisWithCleanup(admin, {
          analysisId: ANALYSIS_ID,
          pullRequestId: PR_ID,
          headSha: HEAD_SHA,
          durationMs: 140,
          message: "Concurrent failure won the status transition",
        });
      },
    });

    await assert.rejects(
      () =>
        persistCompletedAnalysis(
          admin,
          {
            analysisId: ANALYSIS_ID,
            pullRequestId: PR_ID,
            headSha: HEAD_SHA,
          },
          sampleResult as never,
          135,
        ),
      /Atomic persistence failed: analysis_update_failed/,
    );

    // Ensure a subsequent catch handler after the aborted RPC is a safe no-op
    const secondFailAttempt = await failAnalysisWithCleanup(admin, {
      analysisId: ANALYSIS_ID,
      pullRequestId: PR_ID,
      headSha: HEAD_SHA,
      durationMs: 145,
      message: "Atomic persistence failed: analysis_update_failed",
    });

    assert.equal(failureTransitioned, true);
    assert.equal(secondFailAttempt, false);

    const row = store().analyses[0];
    assert.equal(row.status, "failed");
    assert.equal(
      row.error_message,
      "Concurrent failure won the status transition",
    );

    // Because complete_analysis_atomic rolled back its replacement children and
    // failAnalysisWithCleanup cleaned up the committed children, zero child rows
    // remain across all 4 child tables.
    assert.equal(store().analysis_changed_files.length, 0);
    assert.equal(store().analysis_findings.length, 0);
    assert.equal(store().risk_factors.length, 0);
    assert.equal(store().affected_areas.length, 0);

    // Exactly one analysis_failed event and zero analysis_completed events exist
    assert.deepEqual(
      store().analysis_events.map((e) => e.event_type),
      ["analysis_failed"],
    );
  });
});

describe("5. A missing atomic RPC fails closed and does not invent a completed analysis", () => {
  test("a missing atomic RPC on an already-completed analysis does not delete children or downgrade status", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "completed", withChildren: true });
    const row = store().analyses[0];
    row.summary = "original-sentinel-summary";
    row.context_stats = { fixture: "original" };
    row.final_decision = "LOW";
    store().analysis_changed_files[0].path = "src/sentinel-completed.ts";
    store().analysis_findings[0].title = "original-sentinel-finding";
    store().risk_factors[0].title = "original-sentinel-factor";
    store().affected_areas[0].file_path = "src/sentinel-completed.ts";
    store().analysis_findings.push({
      id: "other-finding",
      analysis_id: "other-analysis-id",
      title: "bystander-finding",
    });
    store().analysis_events.push({
      id: "evt-completed-1",
      analysis_id: ANALYSIS_ID,
      pull_request_id: PR_ID,
      event_type: "analysis_completed",
      message: "Completed",
    });

    const beforeParent = JSON.parse(JSON.stringify(store().analyses[0]));
    const beforeChanged = JSON.parse(JSON.stringify(store().analysis_changed_files));
    const beforeFindings = JSON.parse(JSON.stringify(store().analysis_findings));
    const beforeFactors = JSON.parse(JSON.stringify(store().risk_factors));
    const beforeAreas = JSON.parse(JSON.stringify(store().affected_areas));

    setRpcError(
      "Could not find the function public.complete_analysis_atomic in the schema cache",
    );
    const sampleResult = await buildSampleOrchestratorResult();

    await assert.rejects(
      () =>
        persistCompletedAnalysis(
          createFakeClient() as never,
          {
            analysisId: ANALYSIS_ID,
            pullRequestId: PR_ID,
            headSha: HEAD_SHA,
          },
          sampleResult as never,
          40,
        ),
      /Atomic persistence is unavailable: complete_analysis_atomic is not installed/,
    );

    const transitioned = await failAnalysisWithCleanup(
      createFakeClient() as never,
      {
        analysisId: ANALYSIS_ID,
        pullRequestId: PR_ID,
        headSha: HEAD_SHA,
        durationMs: 40,
        message: "Missing RPC must not downgrade a completed analysis",
      },
    );

    assert.equal(transitioned, false);
    assert.deepEqual(store().analyses[0], beforeParent);
    assert.equal(store().analyses[0].status, "completed");
    assert.deepEqual(store().analysis_changed_files, beforeChanged);
    assert.deepEqual(store().analysis_findings, beforeFindings);
    assert.deepEqual(store().risk_factors, beforeFactors);
    assert.deepEqual(store().affected_areas, beforeAreas);
    assert.equal(
      store().analysis_findings.some((f) => f.title === "bystander-finding"),
      true,
    );
    assert.equal(
      store().analysis_events.some((e) => e.event_type === "analysis_failed"),
      false,
    );
    assert.deepEqual(
      store().analysis_events.map((e) => e.event_type),
      ["analysis_completed"],
    );
  });

  test("a missing-function error after a committed completion does not delete children or downgrade status", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "pending", withChildren: false });
    store().analysis_events.push({
      id: "evt-sentinel",
      analysis_id: ANALYSIS_ID,
      pull_request_id: PR_ID,
      event_type: "fixture_sentinel",
      message: "sentinel",
    });

    const sampleResult = await buildSampleOrchestratorResult();
    setOrchestratorHandler(async () => sampleResult);
    installTransactionalAtomicRpc({
      postCommitError:
        "Could not find the function public.complete_analysis_atomic in the schema cache",
    });

    await executeAnalysisJob(defaultJob());

    const row = store().analyses[0];
    assert.equal(row.status, "completed");
    assert.equal(row.error_message, null);
    assert.equal(row.final_decision, "REVIEW_REQUIRED");
    assert.equal(store().analysis_changed_files.length, 1);
    assert.equal(store().analysis_changed_files[0].id, "cf-1");
    assert.equal(store().analysis_changed_files[0].path, "src/auth/token.ts");
    assert.equal(store().analysis_findings.length, 1);
    assert.equal(store().analysis_findings[0].id, "finding-1");
    assert.equal(
      store().analysis_findings[0].title,
      "Token verification accepts any non-empty token",
    );
    assert.equal(store().risk_factors.length, 1);
    assert.equal(store().risk_factors[0].id, "rf-1");
    assert.equal(store().affected_areas.length, 1);
    assert.equal(store().affected_areas[0].id, "aa-1");
    assert.equal(
      store().analysis_events.some((e) => e.event_type === "analysis_failed"),
      false,
    );
    assert.deepEqual(
      store().analysis_events.map((e) => e.event_type),
      ["fixture_sentinel", "analysis_completed"],
    );
    assert.match(
      String(store().analysis_events[1].message),
      /decision REVIEW_REQUIRED/,
    );
  });

  test("a missing atomic RPC does not replace children or mark the analysis completed", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "running", withChildren: true });
    store().analysis_changed_files[0].path = "src/sentinel-inflight.ts";
    store().analysis_findings[0].title = "inflight-sentinel-finding";
    store().analysis_findings.push({
      id: "other-finding",
      analysis_id: "other-analysis-id",
      title: "bystander-finding",
    });
    const beforeParent = JSON.parse(JSON.stringify(store().analyses[0]));
    const beforeChanged = JSON.parse(JSON.stringify(store().analysis_changed_files));
    const beforeFindings = JSON.parse(JSON.stringify(store().analysis_findings));
    const beforeFactors = JSON.parse(JSON.stringify(store().risk_factors));
    const beforeAreas = JSON.parse(JSON.stringify(store().affected_areas));
    setRpcError(
      "Could not find the function public.complete_analysis_atomic in the schema cache",
    );
    const sampleResult = await buildSampleOrchestratorResult();

    await assert.rejects(
      () =>
        persistCompletedAnalysis(
          createFakeClient() as never,
          {
            analysisId: ANALYSIS_ID,
            pullRequestId: PR_ID,
            headSha: HEAD_SHA,
          },
          sampleResult as never,
          40,
        ),
      /Atomic persistence is unavailable: complete_analysis_atomic is not installed[\s\S]*The analysis was not marked completed/,
    );

    assert.deepEqual(store().analyses[0], beforeParent);
    assert.equal(store().analyses[0].status, "running");
    assert.deepEqual(store().analysis_changed_files, beforeChanged);
    assert.deepEqual(store().analysis_findings, beforeFindings);
    assert.deepEqual(store().risk_factors, beforeFactors);
    assert.deepEqual(store().affected_areas, beforeAreas);
    assert.equal(
      store().analysis_findings.some((f) => f.title === "bystander-finding"),
      true,
    );
    assert.equal(
      store().analysis_findings.some(
        (f) => f.title === "Token verification accepts any non-empty token",
      ),
      false,
    );
    assert.equal(store().analysis_events.length, 0);
  });

  test("a missing atomic RPC fails the job without an analysis_completed event", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "pending", withChildren: true });
    store().analysis_findings[0].title = "inflight-sentinel-finding";
    store().analysis_findings.push({
      id: "other-finding",
      analysis_id: "other-analysis-id",
      title: "bystander-finding",
    });
    const sampleResult = await buildSampleOrchestratorResult();
    setOrchestratorHandler(async () => sampleResult);
    setRpcError(
      "Could not find the function public.complete_analysis_atomic in the schema cache",
    );

    await executeAnalysisJob(defaultJob());

    const row = store().analyses[0];
    assert.equal(row.status, "failed");
    assert.match(
      String(row.error_message),
      /Atomic persistence is unavailable: complete_analysis_atomic is not installed/,
    );
    assert.equal(
      store().analysis_changed_files.filter((r) => r.analysis_id === ANALYSIS_ID)
        .length,
      0,
    );
    assert.equal(
      store().analysis_findings.filter((r) => r.analysis_id === ANALYSIS_ID).length,
      0,
    );
    assert.equal(
      store().risk_factors.filter((r) => r.analysis_id === ANALYSIS_ID).length,
      0,
    );
    assert.equal(
      store().affected_areas.filter((r) => r.analysis_id === ANALYSIS_ID).length,
      0,
    );
    assert.equal(
      store().analysis_findings.filter(
        (r) => r.analysis_id === "other-analysis-id",
      ).length,
      1,
    );
    assert.equal(
      store().analysis_events.some((e) => e.event_type === "analysis_completed"),
      false,
    );
    assert.equal(
      store().analysis_events.filter((e) => e.event_type === "analysis_failed")
        .length,
      1,
    );
  });

  test("retry after a missing atomic RPC failure creates a new version once the RPC exists", async () => {
    await loadAnalysesService();
    seedPullRequestAndAnalysis({ status: "pending", withChildren: false });
    const sampleResult = await buildSampleOrchestratorResult();
    setOrchestratorHandler(async () => sampleResult);
    setRpcError(
      "Could not find the function public.complete_analysis_atomic in the schema cache",
    );

    await executeAnalysisJob(defaultJob());
    assert.equal(store().analyses[0].status, "failed");
    assert.equal(
      store().analysis_events.some(
        (e) => e.analysis_id === ANALYSIS_ID && e.event_type === "analysis_completed",
      ),
      false,
    );

    installTransactionalAtomicRpc();
    const retryRes = await startPullRequestAnalysis({
      userId: USER_ID,
      pullRequestId: PR_ID,
    });

    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.ok && retryRes.data.reused, false);
    assert.equal(store().analyses.length, 2);
    assert.equal(store().analyses[0].status, "failed");
    const v2 = store().analyses[1];
    assert.equal(v2.analysis_version, 2);
    assert.equal(v2.status, "completed");
    assert.equal(v2.error_message, null);
    assert.equal(
      store().analysis_findings.filter((f) => f.analysis_id === v2.id).length,
      1,
    );
    assert.equal(
      store().analysis_events.some(
        (e) => e.analysis_id === ANALYSIS_ID && e.event_type === "analysis_completed",
      ),
      false,
    );
    assert.equal(
      store().analysis_events.some(
        (e) => e.analysis_id === v2.id && e.event_type === "analysis_completed",
      ),
      true,
    );
  });
});
