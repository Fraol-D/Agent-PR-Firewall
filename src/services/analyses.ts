import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import {
  buildConfidenceReason,
  buildOverallConfidenceReason,
} from "@/lib/analysis/confidence";
import {
  buildRiskBreakdown,
  computeMergeDecision,
} from "@/lib/analysis/decision";
import {
  buildAffectedAreas,
  computeFinalDecision,
  type DecisionEngineResult,
} from "@/lib/analysis/decision-engine";
import { structureFindingEvidence } from "@/lib/analysis/evidence";
import { verifyFindingEvidence } from "@/lib/analysis/evidence-verify";
import { parsePersistedImpactGraph } from "@/lib/analysis/impact/validate-persisted-graph";
import { logAnalysis } from "@/lib/analysis/log";
import { runPullRequestAnalysis } from "@/lib/analysis/orchestrator";
import { buildPersistedContextStats } from "@/lib/analysis/persisted-context-stats";
import { computeRiskFromFindings } from "@/lib/analysis/risk";
import { assertRepositoryAccess } from "@/services/access";
import { reportAnalysisCheckRun } from "@/services/checks";
import type { ImpactGraphData } from "@/lib/analysis/impact/impact-graph";
import type {
  AnalysisDetail,
  AnalysisFindingRecord,
  AnalysisJobStatus,
  AnalysisPerformanceMetrics,
  AnalysisRecord,
  ChangedFileEvidence,
  DeterministicAnalysisResult,
  FindingSeverity,
  KbPredictedFailureMode,
  OverallAnalysisStatus,
} from "@/lib/analysis/types";
import type {
  Decision,
  RiskClassification,
  ScopeClassification,
  ServiceResult,
} from "@/types/domain";
import type { Json, Tables } from "@/types/database";

function emptySeverity(): Record<FindingSeverity, number> {
  return { info: 0, low: 0, medium: 0, high: 0, critical: 0 };
}

function parsePersistedKnowledgeBase(
  raw: unknown,
): { matches: KbPredictedFailureMode[] } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as { matches?: unknown };
  if (!Array.isArray(candidate.matches)) {
    return null;
  }

  const matches: KbPredictedFailureMode[] = [];
  for (const item of candidate.matches) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const m = item as Record<string, unknown>;
    if (
      typeof m.patternId !== "string" ||
      typeof m.pathGlob !== "string" ||
      typeof m.failureMode !== "string"
    ) {
      continue;
    }
    const sev = m.typicalSeverity;
    const typicalSeverity: FindingSeverity | null =
      sev === "info" ||
      sev === "low" ||
      sev === "medium" ||
      sev === "high" ||
      sev === "critical"
        ? sev
        : null;
    matches.push({
      patternId: m.patternId,
      pathGlob: m.pathGlob,
      matchedPaths: Array.isArray(m.matchedPaths)
        ? m.matchedPaths.filter((p): p is string => typeof p === "string")
        : [],
      findingCategory:
        typeof m.findingCategory === "string" ? m.findingCategory : "",
      fileCategory: typeof m.fileCategory === "string" ? m.fileCategory : "",
      riskArea: typeof m.riskArea === "string" ? m.riskArea : null,
      failureMode: m.failureMode,
      typicalSeverity,
      occurrenceCount:
        typeof m.occurrenceCount === "number" &&
        Number.isFinite(m.occurrenceCount)
          ? m.occurrenceCount
          : 0,
      confirmedCount:
        typeof m.confirmedCount === "number" &&
        Number.isFinite(m.confirmedCount)
          ? m.confirmedCount
          : 0,
      falsePositiveCount:
        typeof m.falsePositiveCount === "number" &&
        Number.isFinite(m.falsePositiveCount)
          ? m.falsePositiveCount
          : 0,
      likelihoodScore:
        typeof m.likelihoodScore === "number" &&
        Number.isFinite(m.likelihoodScore)
          ? m.likelihoodScore
          : 0,
    });
  }

  return { matches };
}

/** Inline analysis maxDuration is 300s; treat longer as abandoned. */
const STALE_ANALYSIS_MS = 6 * 60 * 1000;

const STALE_ANALYSIS_MESSAGE =
  "Analysis timed out or the server process ended before completion. Retry analysis.";

function analysisAgeMs(row: {
  started_at?: string | null;
  created_at?: string | null;
}): number {
  const raw = row.started_at || row.created_at;
  if (!raw) return 0;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? Math.max(0, Date.now() - t) : 0;
}

/**
 * Mark abandoned pending/running rows as failed so the UI stops polling.
 */
async function failStaleAnalysisRow(
  row: Tables<"analyses">,
): Promise<Tables<"analyses">> {
  if (row.status !== "pending" && row.status !== "running") {
    return row;
  }
  if (analysisAgeMs(row) < STALE_ANALYSIS_MS) {
    return row;
  }

  try {
    const admin = createAdminClient();
    const completedAt = new Date().toISOString();
    await admin
      .from("analyses")
      .update({
        status: "failed",
        error_message: STALE_ANALYSIS_MESSAGE,
        completed_at: completedAt,
      })
      .eq("id", row.id)
      .in("status", ["pending", "running"]);

    return {
      ...row,
      status: "failed",
      error_message: STALE_ANALYSIS_MESSAGE,
      completed_at: completedAt,
    };
  } catch (err) {
    console.error("failStaleAnalysisRow:", err);
    return row;
  }
}

function mapAnalysis(
  row: Tables<"analyses">,
  currentHeadSha: string | null,
): AnalysisRecord {
  return {
    id: row.id,
    pullRequestId: row.pull_request_id,
    analysisVersion: row.analysis_version,
    status: row.status as AnalysisJobStatus,
    headSha: row.head_sha,
    overallStatus: row.overall_status as OverallAnalysisStatus | null,
    summary: row.summary,
    errorMessage: row.error_message,
    filesChanged: row.files_changed,
    linesAdded: row.lines_added,
    linesDeleted: row.lines_deleted,
    provider: row.provider,
    model: row.model,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    durationMs: row.duration_ms ?? null,
    evaluationNotes: row.evaluation_notes ?? null,
    createdAt: row.created_at,
    isOutdated: Boolean(
      currentHeadSha &&
        row.head_sha &&
        row.status === "completed" &&
        row.head_sha !== currentHeadSha,
    ),
    riskScore: row.risk_score ?? null,
    riskClassification: row.risk_classification ?? null,
    scopeScore: row.scope_score ?? null,
    scopeClassification: row.scope_classification ?? null,
    impactClassification: row.impact_classification ?? null,
    finalDecision: row.final_decision ?? null,
  };
}

function recomputeFinalDecisionFromStored(input: {
  findings: AnalysisFindingRecord[];
  deterministic: DeterministicAnalysisResult | null;
  row: Tables<"analyses">;
  affectedAreas: AnalysisDetail["affectedAreas"];
}): DecisionEngineResult {
  const intent = input.deterministic?.intentScope ?? null;
  const risk = computeRiskFromFindings(input.findings, input.deterministic);

  const riskScore = input.row.risk_score ?? risk.riskScore;
  const riskClassification = (input.row.risk_classification ??
    risk.riskClassification) as RiskClassification;
  const scopeScore =
    input.row.scope_score ?? intent?.scopeScore ?? 50;
  const scopeClassification = (input.row.scope_classification ??
    intent?.scopeClassificationDb ??
    "UNKNOWN") as ScopeClassification;

  const stats = (input.row.context_stats ?? null) as {
    impact?: {
      classification?: string;
      confidence?: number;
      explanation?: string;
    };
  } | null;

  const impactClassification =
    (input.row.impact_classification as DecisionEngineResult["impactClassification"]) ??
    (stats?.impact?.classification as DecisionEngineResult["impactClassification"]) ??
    null;

  return computeFinalDecision({
    riskScore,
    riskClassification,
    scopeScore,
    scopeClassification,
    impactClassification,
    impactConfidence: stats?.impact?.confidence ?? null,
    impactExplanation: stats?.impact?.explanation ?? null,
    riskFactors: risk.factors,
    affectedAreas: input.affectedAreas.map((a) => ({
      filePath: a.filePath,
      affectedArea: a.affectedArea,
      impactType: a.impactType,
      explanation: a.explanation,
    })),
    scopeCreepDetected: intent?.scopeCreepDetected,
    unrelatedFiles: intent?.unrelatedFiles,
    coverage: intent?.coverage,
    sensitiveAreas: input.deterministic?.sensitiveAreas,
  });
}

function finalDecisionToMergeDecision(
  d: Decision | string | null | undefined,
): "safe_to_merge" | "review_recommended" | "block_merge" {
  switch (d) {
    case "LOW":
      return "safe_to_merge";
    case "BLOCKED":
      return "block_merge";
    case "REVIEW_REQUIRED":
    case "REVIEW_RECOMMENDED":
    default:
      return "review_recommended";
  }
}

export async function getAnalysisPerformanceMetrics(
  userId: string,
): Promise<ServiceResult<AnalysisPerformanceMetrics>> {
  try {
    const supabase = await createClient();
    const { data: repos, error: repoError } = await supabase
      .from("repositories")
      .select("id")
      .eq("connected_by_user_id", userId);

    if (repoError) {
      return {
        ok: false,
        error: "Failed to load performance metrics",
        code: "db_error",
      };
    }

    const repoIds = (repos ?? []).map((r) => r.id);
    if (repoIds.length === 0) {
      return {
        ok: true,
        data: {
          totalCompleted: 0,
          averageDurationMs: null,
          fastestDurationMs: null,
          slowestDurationMs: null,
        },
      };
    }

    const { data: prs, error: prError } = await supabase
      .from("pull_requests")
      .select("id")
      .in("repository_id", repoIds);

    if (prError) {
      return {
        ok: false,
        error: "Failed to load performance metrics",
        code: "db_error",
      };
    }

    const prIds = (prs ?? []).map((p) => p.id);
    if (prIds.length === 0) {
      return {
        ok: true,
        data: {
          totalCompleted: 0,
          averageDurationMs: null,
          fastestDurationMs: null,
          slowestDurationMs: null,
        },
      };
    }

    const { data: analyses, error } = await supabase
      .from("analyses")
      .select("duration_ms")
      .in("pull_request_id", prIds)
      .eq("status", "completed")
      .not("duration_ms", "is", null);

    if (error) {
      return {
        ok: false,
        error: "Failed to load performance metrics",
        code: "db_error",
      };
    }

    const durations = (analyses ?? [])
      .map((a) => a.duration_ms)
      .filter((d): d is number => typeof d === "number" && d >= 0);

    if (durations.length === 0) {
      return {
        ok: true,
        data: {
          totalCompleted: 0,
          averageDurationMs: null,
          fastestDurationMs: null,
          slowestDurationMs: null,
        },
      };
    }

    const sum = durations.reduce((a, b) => a + b, 0);
    return {
      ok: true,
      data: {
        totalCompleted: durations.length,
        averageDurationMs: Math.round(sum / durations.length),
        fastestDurationMs: Math.min(...durations),
        slowestDurationMs: Math.max(...durations),
      },
    };
  } catch (err) {
    console.error("getAnalysisPerformanceMetrics:", err);
    return {
      ok: false,
      error: "Failed to load performance metrics",
      code: "unexpected",
    };
  }
}

export async function listAnalysesForPullRequest(
  userId: string,
  pullRequestId: string,
  currentHeadSha: string | null,
): Promise<ServiceResult<AnalysisRecord[]>> {
  try {
    const supabase = await createClient();
    // Authorization via PR ownership is enforced by RLS on analyses
    const { data: pr, error: prError } = await supabase
      .from("pull_requests")
      .select("id, repositories!inner(connected_by_user_id)")
      .eq("id", pullRequestId)
      .maybeSingle();

    if (prError) {
      return { ok: false, error: "Failed to authorize pull request", code: "db_error" };
    }
    if (!pr) {
      return { ok: true, data: [] };
    }
    const prRow = pr as unknown as {
      id: string;
      repositories: { connected_by_user_id: string };
    };
    if (prRow.repositories.connected_by_user_id !== userId) {
      return { ok: true, data: [] };
    }

    const { data, error } = await supabase
      .from("analyses")
      .select("*")
      .eq("pull_request_id", pullRequestId)
      .order("analysis_version", { ascending: false });

    if (error) {
      console.error("listAnalysesForPullRequest:", error.message);
      return { ok: false, error: "Failed to load analyses", code: "db_error" };
    }

    return {
      ok: true,
      data: (data ?? []).map((row) => mapAnalysis(row, currentHeadSha)),
    };
  } catch (err) {
    console.error("listAnalysesForPullRequest unexpected:", err);
    return { ok: false, error: "Failed to load analyses", code: "unexpected" };
  }
}

export async function getAnalysisDetail(
  userId: string,
  analysisId: string,
  currentHeadSha: string | null,
): Promise<ServiceResult<AnalysisDetail | null>> {
  try {
    const supabase = await createClient();
    const { data: analysis, error } = await supabase
      .from("analyses")
      .select("*")
      .eq("id", analysisId)
      .maybeSingle();

    if (error) {
      return { ok: false, error: "Failed to load analysis", code: "db_error" };
    }
    if (!analysis) {
      return { ok: true, data: null };
    }

    // Heal abandoned in-flight jobs (prevents infinite client polling)
    const analysisRow = await failStaleAnalysisRow(analysis);

    // Verify ownership
    const { data: pr } = await supabase
      .from("pull_requests")
      .select("id, head_sha, repositories!inner(connected_by_user_id)")
      .eq("id", analysisRow.pull_request_id)
      .maybeSingle();

    const prRow = pr as unknown as {
      id: string;
      head_sha: string | null;
      repositories: { connected_by_user_id: string };
    } | null;
    if (!prRow || prRow.repositories.connected_by_user_id !== userId) {
      return { ok: true, data: null };
    }

    const [{ data: findings }, { data: files }, { data: areas }, { data: stage5Events }] =
      await Promise.all([
        supabase
          .from("analysis_findings")
          .select("*")
          .eq("analysis_id", analysisId)
          .order("sort_order", { ascending: true }),
        supabase
          .from("analysis_changed_files")
          .select("*")
          .eq("analysis_id", analysisId)
          .order("path", { ascending: true }),
        supabase
          .from("affected_areas")
          .select("*")
          .eq("analysis_id", analysisId)
          .order("file_path", { ascending: true }),
        supabase
          .from("analysis_events")
          .select("event_type, metadata, created_at")
          .eq("analysis_id", analysisId)
          .in("event_type", ["human_override", "check_run_reported"])
          .order("created_at", { ascending: false }),
      ]);

    const severityBreakdown = emptySeverity();
    const mappedFindings: AnalysisFindingRecord[] = (findings ?? []).map(
      (f) => {
        const sev = f.severity as FindingSeverity;
        severityBreakdown[sev] = (severityBreakdown[sev] ?? 0) + 1;
        const affectedFiles = Array.isArray(f.affected_files)
          ? (f.affected_files as string[])
          : [];
        const confidence =
          f.confidence === null || f.confidence === undefined
            ? null
            : Number(f.confidence);
        const base = {
          id: f.id,
          analysisId: f.analysis_id,
          category: f.category as AnalysisFindingRecord["category"],
          severity: sev,
          title: f.title,
          summary: f.summary,
          explanation: f.explanation,
          evidence: f.evidence ?? "",
          affectedFiles,
          confidence,
          isInference: f.is_inference,
          sortOrder: f.sort_order,
        };
        return {
          ...base,
          confidenceReason: buildConfidenceReason(base),
          structuredEvidence: structureFindingEvidence(base),
        };
      },
    );

    const changedFiles: ChangedFileEvidence[] = (files ?? []).map((f) => ({
      path: f.path,
      previousPath: f.previous_path,
      status: f.status as ChangedFileEvidence["status"],
      additions: f.additions,
      deletions: f.deletions,
      category: f.category as ChangedFileEvidence["category"],
      isBinary: f.is_binary,
      excludedFromAi: f.excluded_from_ai,
      excludeReason: f.exclude_reason,
      patchExcerpt: f.patch_excerpt,
    }));

    for (const finding of mappedFindings) {
      finding.evidenceVerification = verifyFindingEvidence(finding, changedFiles);
    }

    const deterministicResult =
      (analysisRow.deterministic_result as unknown as DeterministicAnalysisResult) ??
      null;

    let affectedAreas: AnalysisDetail["affectedAreas"] = (areas ?? []).map(
      (a) => ({
        id: a.id,
        filePath: a.file_path,
        affectedArea: a.affected_area,
        impactType: a.impact_type,
        confidence:
          a.confidence === null || a.confidence === undefined
            ? null
            : Number(a.confidence),
        explanation: a.explanation ?? null,
      }),
    );

    // Backfill affected areas for legacy analyses (no DB rows yet)
    if (affectedAreas.length === 0 && deterministicResult) {
      affectedAreas = buildAffectedAreas({
        deterministic: deterministicResult,
        intentScope: deterministicResult.intentScope,
      }).map((a) => ({
        filePath: a.filePath,
        affectedArea: a.affectedArea,
        impactType: a.impactType,
        confidence: a.confidence,
        explanation: a.explanation,
      }));
    }

    // Stage 2.6 legacy merge decision (UX fallback)
    const decisionResult = computeMergeDecision({
      findings: mappedFindings,
      deterministic: deterministicResult,
      aiOverallStatus: analysisRow.overall_status as OverallAnalysisStatus | null,
      intentScope: deterministicResult?.intentScope ?? null,
    });

    // Stage 4 final decision (recomputed so reasons always available)
    const finalDecisionResult = recomputeFinalDecisionFromStored({
      findings: mappedFindings,
      deterministic: deterministicResult,
      row: analysisRow,
      affectedAreas,
    });

    const primaryReason =
      finalDecisionResult.reasons.find((r) => r.source === "risk_factor")
        ?.message ??
      finalDecisionResult.reasons[0]?.message ??
      decisionResult.primaryReason;

    const contextStats =
      analysisRow.context_stats &&
      typeof analysisRow.context_stats === "object" &&
      !Array.isArray(analysisRow.context_stats)
        ? (analysisRow.context_stats as Record<string, unknown>)
        : null;
    const impactStats =
      contextStats?.impact &&
      typeof contextStats.impact === "object" &&
      !Array.isArray(contextStats.impact)
        ? (contextStats.impact as Record<string, unknown>)
        : null;
    const impactGraph: ImpactGraphData | null = parsePersistedImpactGraph(
      impactStats?.graph,
    );
    const knowledgeBase = parsePersistedKnowledgeBase(
      contextStats?.knowledgeBase,
    );

    const statsOverride = (
      contextStats as {
        humanOverride?: {
          action?: string;
          note?: string | null;
          actorUserId?: string;
          createdAt?: string;
          originalDecision?: string;
        };
      } | null
    )?.humanOverride;

    const overrideEvent = (stage5Events ?? []).find(
      (e) => e.event_type === "human_override",
    );
    const overrideMeta = (overrideEvent?.metadata ?? {}) as Record<
      string,
      unknown
    >;
    const humanOverride =
      statsOverride?.action === "approve" ||
      statsOverride?.action === "keep_blocked"
        ? {
            action: statsOverride.action as "approve" | "keep_blocked",
            note: statsOverride.note ?? null,
            actorUserId: statsOverride.actorUserId ?? "",
            createdAt: statsOverride.createdAt ?? overrideEvent?.created_at ?? "",
            originalDecision: statsOverride.originalDecision ?? "",
          }
        : overrideEvent
          ? {
              action:
                overrideMeta.action === "keep_blocked"
                  ? ("keep_blocked" as const)
                  : ("approve" as const),
              note:
                typeof overrideMeta.note === "string" ? overrideMeta.note : null,
              actorUserId:
                typeof overrideMeta.actor_user_id === "string"
                  ? overrideMeta.actor_user_id
                  : "",
              createdAt: overrideEvent.created_at,
              originalDecision:
                typeof overrideMeta.original_decision === "string"
                  ? overrideMeta.original_decision
                  : "",
            }
          : null;

    const checkEvent = (stage5Events ?? []).find(
      (e) => e.event_type === "check_run_reported",
    );
    const checkMeta = (checkEvent?.metadata ?? {}) as Record<string, unknown>;
    const checkId = Number(checkMeta.check_run_id);
    const checkRun =
      Number.isFinite(checkId) && checkId > 0
        ? {
            id: checkId,
            htmlUrl:
              typeof checkMeta.html_url === "string" ? checkMeta.html_url : null,
            conclusion:
              typeof checkMeta.conclusion === "string"
                ? checkMeta.conclusion
                : "",
          }
        : null;

    return {
      ok: true,
      data: {
        ...mapAnalysis(analysisRow, currentHeadSha ?? prRow.head_sha),
        overallStatus: decisionResult.overallStatus,
        finalDecision: finalDecisionResult.finalDecision,
        riskScore: finalDecisionResult.riskScore,
        riskClassification: finalDecisionResult.riskClassification,
        scopeScore: finalDecisionResult.scopeScore,
        scopeClassification: finalDecisionResult.scopeClassification,
        impactClassification: finalDecisionResult.impactClassification,
        findings: mappedFindings,
        changedFiles,
        deterministicResult,
        severityBreakdown,
        decision: finalDecisionToMergeDecision(finalDecisionResult.finalDecision),
        primaryReason,
        decisionTrace: decisionResult.trace,
        overallConfidence: decisionResult.overallConfidence,
        overallConfidenceReason: buildOverallConfidenceReason(
          decisionResult.overallConfidence,
          {
            docsOnly: decisionResult.docsOnly,
            findingCount: mappedFindings.length,
          },
        ),
        riskBreakdown: buildRiskBreakdown(mappedFindings),
        docsOnly: decisionResult.docsOnly,
        intentScope: deterministicResult?.intentScope ?? null,
        finalDecisionResult,
        affectedAreas,
        impactGraph,
        humanOverride,
        checkRun,
        knowledgeBase,
      },
    };
  } catch (err) {
    console.error("getAnalysisDetail unexpected:", err);
    return { ok: false, error: "Failed to load analysis", code: "unexpected" };
  }
}

export async function getLatestAnalysisForPullRequest(
  userId: string,
  pullRequestId: string,
  currentHeadSha: string | null,
): Promise<ServiceResult<AnalysisDetail | null>> {
  const list = await listAnalysesForPullRequest(
    userId,
    pullRequestId,
    currentHeadSha,
  );
  if (!list.ok) return list;
  if (list.data.length === 0) return { ok: true, data: null };
  return getAnalysisDetail(userId, list.data[0].id, currentHeadSha);
}

/**
 * Start analysis for a PR the user owns. Idempotent for in-flight jobs on same SHA.
 * force=true creates a new version even if completed exists for the SHA.
 */
export async function startPullRequestAnalysis(input: {
  userId: string;
  pullRequestId: string;
  force?: boolean;
  source?: "user" | "webhook_synchronize";
}): Promise<ServiceResult<{ analysisId: string; reused: boolean }>> {
  try {
    const admin = createAdminClient();

    const { data: prRaw, error: prError } = await admin
      .from("pull_requests")
      .select(
        "*, repositories!inner(id, owner, name, full_name, default_branch, installation_id, github_installation_id, connected_by_user_id, connection_status)",
      )
      .eq("id", input.pullRequestId)
      .maybeSingle();

    if (prError || !prRaw) {
      return { ok: false, error: "Pull request not found", code: "not_found" };
    }

    const pr = prRaw as unknown as Tables<"pull_requests"> & {
      repositories: {
        id: string;
        owner: string;
        name: string;
        full_name: string;
        default_branch: string;
        installation_id: string | null;
        github_installation_id: number | null;
        connected_by_user_id: string;
        connection_status: string;
      };
    };

    const repo = pr.repositories;

    if (repo.connected_by_user_id !== input.userId) {
      return { ok: false, error: "Unauthorized", code: "unauthorized" };
    }
    if (!repo.github_installation_id) {
      return {
        ok: false,
        error: "Repository is missing GitHub installation metadata",
        code: "misconfigured",
      };
    }

    const access = await assertRepositoryAccess(admin, input.userId, {
      github_installation_id: repo.github_installation_id,
      installation_id: repo.installation_id ?? null,
      connected_by_user_id: repo.connected_by_user_id,
    });
    if (!access.ok) {
      return { ok: false, error: "Unauthorized", code: "unauthorized" };
    }
    if (!pr.head_sha) {
      return {
        ok: false,
        error: "Pull request has no head SHA to analyze",
        code: "missing_sha",
      };
    }

    // Reuse in-flight analysis for same SHA only if still fresh.
    // Stale pending/running rows (crashed request, tab closed mid-run) would
    // otherwise pin the client in an infinite poll loop.
    const { data: inFlight } = await admin
      .from("analyses")
      .select("id, status, started_at, created_at")
      .eq("pull_request_id", input.pullRequestId)
      .eq("head_sha", pr.head_sha)
      .in("status", ["pending", "running"])
      .order("analysis_version", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (inFlight) {
      if (analysisAgeMs(inFlight) < STALE_ANALYSIS_MS) {
        return {
          ok: true,
          data: { analysisId: inFlight.id, reused: true },
        };
      }

      await admin
        .from("analyses")
        .update({
          status: "failed",
          error_message: STALE_ANALYSIS_MESSAGE,
          completed_at: new Date().toISOString(),
        })
        .eq("id", inFlight.id)
        .in("status", ["pending", "running"]);
    }

    // Reuse completed analysis for same SHA unless force
    if (!input.force) {
      const { data: completed } = await admin
        .from("analyses")
        .select("id")
        .eq("pull_request_id", input.pullRequestId)
        .eq("head_sha", pr.head_sha)
        .eq("status", "completed")
        .order("analysis_version", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (completed) {
        return {
          ok: true,
          data: { analysisId: completed.id, reused: true },
        };
      }
    }

    const { data: latest } = await admin
      .from("analyses")
      .select("analysis_version")
      .eq("pull_request_id", input.pullRequestId)
      .order("analysis_version", { ascending: false })
      .limit(1)
      .maybeSingle();

    const nextVersion = (latest?.analysis_version ?? 0) + 1;
    const now = new Date().toISOString();

    const { data: created, error: createError } = await admin
      .from("analyses")
      .insert({
        pull_request_id: input.pullRequestId,
        analysis_version: nextVersion,
        status: "pending",
        head_sha: pr.head_sha,
        started_at: now,
      })
      .select("*")
      .single();

    if (createError || !created) {
      console.error("startPullRequestAnalysis create:", createError?.message);
      return {
        ok: false,
        error: "Failed to create analysis job",
        code: "db_error",
      };
    }

    await admin.from("analysis_events").insert({
      analysis_id: created.id,
      pull_request_id: input.pullRequestId,
      event_type: "analysis_started",
      message: `Analysis v${nextVersion} queued for ${pr.head_sha.slice(0, 7)}`,
      metadata: {
        head_sha: pr.head_sha,
        version: nextVersion,
        source: input.source ?? "user",
      },
    });

    logAnalysis("analysis_started", {
      analysisId: created.id,
      pullRequestId: input.pullRequestId,
      headSha: pr.head_sha,
    });

    // Run inline so serverless runtimes do not cancel the job.
    // Status transitions pending → running → completed/failed for the client poller.
    // Pin headSha from job creation — never re-read live tip mid-run.
    await executeAnalysisJob({
      analysisId: created.id,
      pullRequestId: input.pullRequestId,
      repositoryId: repo.id,
      headSha: pr.head_sha,
      pullNumber: pr.number,
      title: pr.title,
      description: pr.description,
      authorLogin: pr.author_login,
      sourceBranch: pr.source_branch,
      targetBranch: pr.target_branch,
      htmlUrl: pr.html_url,
      owner: repo.owner,
      name: repo.name,
      fullName: repo.full_name,
      defaultBranch: repo.default_branch,
      installationId: repo.github_installation_id,
    });

    return {
      ok: true,
      data: { analysisId: created.id, reused: false },
    };
  } catch (err) {
    console.error("startPullRequestAnalysis unexpected:", err);
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to start analysis",
      code: "unexpected",
    };
  }
}

export async function executeAnalysisJob(job: {
  analysisId: string;
  pullRequestId: string;
  repositoryId?: string;
  headSha: string;
  pullNumber: number;
  title: string;
  description: string | null;
  authorLogin: string;
  sourceBranch: string;
  targetBranch: string;
  htmlUrl: string | null;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  installationId: number;
}): Promise<void> {
  const admin = createAdminClient();
  const startedMs = Date.now();
  const started = new Date(startedMs).toISOString();

  try {
    // Guard: refuse to run if stored SHA was mutated
    const { data: row } = await admin
      .from("analyses")
      .select("head_sha, status")
      .eq("id", job.analysisId)
      .single();

    if (!row || row.head_sha !== job.headSha) {
      throw new Error(
        "Analysis SHA integrity check failed before run (stored SHA mismatch)",
      );
    }

    if (row.status !== "pending" && row.status !== "running") {
      return;
    }

    await admin
      .from("analyses")
      .update({ status: "running", started_at: started })
      .eq("id", job.analysisId)
      .eq("pull_request_id", job.pullRequestId)
      .eq("head_sha", job.headSha)
      .in("status", ["pending", "running"]);

    const result = await runPullRequestAnalysis({
      analysisId: job.analysisId,
      pullRequestId: job.pullRequestId,
      repositoryId: job.repositoryId,
      owner: job.owner,
      repo: job.name,
      pullNumber: job.pullNumber,
      installationId: job.installationId,
      headSha: job.headSha,
      repository: {
        fullName: job.fullName,
        owner: job.owner,
        name: job.name,
        defaultBranch: job.defaultBranch,
      },
      pullRequest: {
        number: job.pullNumber,
        title: job.title,
        description: job.description,
        authorLogin: job.authorLogin,
        sourceBranch: job.sourceBranch,
        targetBranch: job.targetBranch,
        htmlUrl: job.htmlUrl,
      },
    });

    if (result.headSha !== job.headSha) {
      throw new Error(
        `Analysis SHA integrity violation after fetch (expected ${job.headSha.slice(0, 12)}, got ${result.headSha.slice(0, 12)})`,
      );
    }

    const durationMs = Math.max(0, Date.now() - startedMs);

    await persistCompletedAnalysis(admin, job, result, durationMs);

    // Persist extracted task row (best-effort)
    try {
      await admin.from("tasks").insert({
        pull_request_id: job.pullRequestId,
        source_type: "pr_title",
        title: result.intentScope.taskSummary.slice(0, 200),
        description: result.intentScope.scopeMatchReason.slice(0, 1000),
        extracted_content: [
          result.intentScope.taskSummary,
          `classification=${result.intentScope.classification}`,
          `scopeMatch=${result.intentScope.scopeMatch}`,
          `coverage=${result.intentScope.coverage}`,
          ...result.intentScope.taskSources.map(
            (s) => `[${s.type}] ${s.excerpt}`,
          ),
        ]
          .join("\n")
          .slice(0, 8000),
      });
    } catch {
      /* non-fatal */
    }

    logAnalysis("persistence_completed", {
      analysisId: job.analysisId,
      pullRequestId: job.pullRequestId,
      headSha: job.headSha,
      durationMs,
      findingsCount: result.ai.findings.length,
      filesChanged: result.deterministic.filesChanged,
      ok: true,
    });

    // Stage 5 — advisory Check Run (never fail the analysis)
    try {
      const check = await reportAnalysisCheckRun({
        analysisId: job.analysisId,
        pullRequestId: job.pullRequestId,
        owner: job.owner,
        repo: job.name,
        installationId: job.installationId,
        headSha: job.headSha,
        decision: result.finalDecision.finalDecision,
        summary: result.ai.summary,
        reasons: result.finalDecision.reasons,
      });
      if (!check.ok) {
        console.warn("Check run not reported:", check.error);
      }
    } catch (checkErr) {
      console.warn("Check run reporting failed:", checkErr);
    }

    logAnalysis("analysis_completed", {
      analysisId: job.analysisId,
      pullRequestId: job.pullRequestId,
      headSha: job.headSha,
      provider: result.ai.provider,
      model: result.ai.model,
      durationMs,
      findingsCount: result.ai.findings.length,
      ok: true,
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Analysis failed unexpectedly";
    const durationMs = Math.max(0, Date.now() - startedMs);

    await failAnalysisWithCleanup(admin, {
      analysisId: job.analysisId,
      pullRequestId: job.pullRequestId,
      headSha: job.headSha,
      durationMs,
      message,
    });
  }
}

/**
 * Transitions an eligible in-flight analysis (pending/running) to failed and
 * cleans up its child records only when that guarded status transition
 * succeeds. Never overwrites or deletes children of a completed analysis.
 */
export async function failAnalysisWithCleanup(
  admin: ReturnType<typeof createAdminClient>,
  input: {
    analysisId: string;
    pullRequestId: string;
    headSha: string;
    durationMs: number;
    message: string;
  },
): Promise<boolean> {
  const { data: failedRow, error: updateError } = await admin
    .from("analyses")
    .update({
      status: "failed",
      completed_at: new Date().toISOString(),
      duration_ms: input.durationMs,
      error_message: input.message.slice(0, 1000),
    })
    .eq("id", input.analysisId)
    .eq("pull_request_id", input.pullRequestId)
    .eq("head_sha", input.headSha)
    .in("status", ["pending", "running"])
    .select("id")
    .maybeSingle();

  if (updateError) {
    console.error(
      "Failed to record analysis failure status:",
      updateError.message,
    );
    return false;
  }

  if (!failedRow) {
    return false;
  }

  logAnalysis(
    "analysis_failed",
    {
      analysisId: input.analysisId,
      pullRequestId: input.pullRequestId,
      headSha: input.headSha,
      durationMs: input.durationMs,
      reason: input.message.slice(0, 300),
      ok: false,
    },
    "error",
  );

  try {
    await cleanupAnalysisChildren(admin, input.analysisId);
  } catch (cleanupErr) {
    console.error(
      "Analysis child cleanup failed while recording analysis failure:",
      cleanupErr,
    );
  }

  await admin.from("analysis_events").insert({
    analysis_id: input.analysisId,
    pull_request_id: input.pullRequestId,
    event_type: "analysis_failed",
    message: input.message.slice(0, 500),
    metadata: { duration_ms: input.durationMs, head_sha: input.headSha },
  });

  return true;
}

/**
 * Writes a finished analysis through complete_analysis_atomic.
 * context_stats comes from buildPersistedContextStats, including impact.graph.
 * That RPC is the only completion write: it stores child rows, the parent
 * status, and the completion event in one transaction. When the function is
 * not installed, this throws and leaves the analysis unchanged. Callers record
 * failure through failAnalysisWithCleanup.
 */
export async function persistCompletedAnalysis(
  admin: ReturnType<typeof createAdminClient>,
  job: {
    analysisId: string;
    pullRequestId: string;
    headSha: string;
  },
  result: Awaited<ReturnType<typeof runPullRequestAnalysis>>,
  durationMs: number,
): Promise<void> {
  const changedFilesJson = result.deterministic.changedFiles.map((f) => ({
    path: f.path,
    previous_path: f.previousPath ?? "",
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    category: f.category,
    is_binary: f.isBinary,
    excluded_from_ai: f.excludedFromAi,
    exclude_reason: f.excludeReason ?? "",
    patch_excerpt: f.excludedFromAi
      ? ""
      : (f.patchExcerpt?.slice(0, 1500) ?? ""),
  }));

  const findingsJson = result.ai.findings.map((f, index) => ({
    category: f.category,
    severity: f.severity,
    title: f.title,
    summary: f.summary,
    explanation: f.explanation,
    evidence: f.evidence,
    affected_files: f.affectedFiles,
    confidence: f.confidence,
    is_inference: f.isInference,
    sort_order: index,
  }));

  const riskFactorsJson = result.risk.factors.map((f) => ({
    category: f.category,
    severity: f.severity,
    score_contribution: f.scoreContribution,
    title: f.title,
    description: f.description,
    source_file: f.sourceFile ?? "",
    metadata: (f.metadata ?? {}) as Json,
  }));

  const affectedAreasJson = result.affectedAreas.map((a) => ({
    file_path: a.filePath,
    affected_area: a.affectedArea,
    impact_type: a.impactType,
    confidence: a.confidence,
    explanation: a.explanation ?? "",
  }));

  // complete_analysis_atomic (migration 005) writes findings, factors,
  // affected areas, the parent row, and analysis_completed in one transaction.
  const rpcArgs: Record<string, unknown> = {
    p_analysis_id: job.analysisId,
    p_pull_request_id: job.pullRequestId,
    p_head_sha: job.headSha,
    p_summary: result.ai.summary,
    p_overall_status: result.ai.overallStatus,
    p_files_changed: result.deterministic.filesChanged,
    p_lines_added: result.deterministic.linesAdded,
    p_lines_deleted: result.deterministic.linesDeleted,
    p_provider: result.ai.provider,
    p_model: result.ai.model,
    p_deterministic_result: result.deterministic as unknown as Json,
    p_context_stats: buildPersistedContextStats({
      contextStats: result.context.stats,
      baseSha: result.baseSha,
      headSha: result.headSha,
      intentScope: result.intentScope,
      decisionEngine: result.finalDecision,
      impact: result.impact,
      knowledgeBase: result.knowledgeBase,
    }) as unknown as Json,
    p_risk_classification: result.risk.riskClassification,
    p_duration_ms: durationMs,
    p_changed_files: changedFilesJson as unknown as Json,
    p_findings: findingsJson as unknown as Json,
    p_risk_factors: riskFactorsJson as unknown as Json,
    p_event_message: `Analysis completed with ${result.ai.findings.length} finding(s); decision ${result.finalDecision.finalDecision}; impact ${result.impact.impactClassification}`,
    p_event_metadata: {
      overall_status: result.ai.overallStatus,
      findings: result.ai.findings.length,
      duration_ms: durationMs,
      head_sha: job.headSha,
      scope_match: result.intentScope.scopeMatch,
      scope_score: result.intentScope.scopeScore,
      final_decision: result.finalDecision.finalDecision,
      risk_score: result.risk.riskScore,
      impact_classification: result.impact.impactClassification,
    } as unknown as Json,
    p_risk_score: result.risk.riskScore,
    p_scope_score: result.intentScope.scopeScore,
    p_scope_classification: result.intentScope.scopeClassificationDb,
    p_impact_classification: result.finalDecision.impactClassification,
    p_final_decision: result.finalDecision.finalDecision,
    p_affected_areas: affectedAreasJson as unknown as Json,
  };

  const { error: persistError } = await (
    admin as unknown as {
      rpc: (
        fn: string,
        args: Record<string, unknown>,
      ) => Promise<{ error: AtomicRpcError | null }>;
    }
  ).rpc("complete_analysis_atomic", rpcArgs);

  if (persistError) {
    if (isMissingAtomicRpc(persistError)) {
      throw new Error(
        `Atomic persistence is unavailable: complete_analysis_atomic is not installed (${persistError.message}). The analysis was not marked completed.`,
      );
    }
    throw new Error(`Atomic persistence failed: ${persistError.message}`);
  }
}

type AtomicRpcError = {
  message: string;
  code?: string | null;
  details?: string | null;
  hint?: string | null;
};

/**
 * True only when this complete_analysis_atomic call itself is unavailable.
 * PGRST002 and a generic schema-cache failure are connectivity errors.
 * A missing-function error must name this function, not some other one.
 */
function isMissingAtomicRpc(error: AtomicRpcError): boolean {
  const code = (error.code ?? "").trim().toUpperCase();
  if (code === "PGRST002") return false;

  const text = [error.message, error.details, error.hint]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n");
  const namesAtomic = /complete_analysis_atomic/i.test(text);

  if (code === "PGRST202") {
    return namesAtomic || !/function/i.test(text);
  }

  if (!namesAtomic) return false;

  return text.split("\n").some((line) => {
    const namesThisFunction = /complete_analysis_atomic/i.test(line);
    if (!namesThisFunction) return false;
    if (/\bPGRST202\b/.test(line)) return true;
    if (/function\s+/i.test(line) && /does not exist/i.test(line)) return true;
    return (
      /could not find the function/i.test(line) && /schema cache/i.test(line)
    );
  });
}

/** Deletes one analysis's child rows. Only call after a failed-status claim. */
async function cleanupAnalysisChildren(
  admin: ReturnType<typeof createAdminClient>,
  analysisId: string,
): Promise<void> {
  const results = await Promise.all([
    admin.from("analysis_changed_files").delete().eq("analysis_id", analysisId),
    admin.from("analysis_findings").delete().eq("analysis_id", analysisId),
    admin.from("risk_factors").delete().eq("analysis_id", analysisId),
    admin.from("affected_areas").delete().eq("analysis_id", analysisId),
  ]);
  const failed = results.find((result) => result.error);
  if (failed?.error) {
    throw new Error(failed.error.message);
  }
}

// severity scoring lives in src/lib/analysis/risk (computeRiskFromFindings)
