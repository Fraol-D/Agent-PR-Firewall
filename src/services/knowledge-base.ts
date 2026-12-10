/**
 * Failure Knowledge Base — server-side service.
 * All writes use the service-role admin client (migration 009 revokes client writes).
 * Every KB database call is fail-soft so analysis never fails if migration 009 is not yet applied.
 */

import {
  buildPatternKey,
  deriveFailureGlob,
} from "@/lib/analysis/knowledge-base";
import type {
  FindingSeverity,
  KbPredictedFailureMode,
} from "@/lib/analysis/types";
import { createAdminClient } from "@/lib/supabase/admin";
import { getAnalysisDetail } from "@/services/analyses";
import type { Json, Tables } from "@/types/database";
import type { ServiceResult } from "@/types/domain";

export type FindingOutcome =
  | "confirmed_issue"
  | "false_positive"
  | "overridden"
  | "accepted";

export type KnowledgeBaseErrorCode =
  | "invalid"
  | "unauthorized"
  | "not_found"
  | "not_ready"
  | "kb_unavailable"
  | "db_error";

const VALID_OUTCOMES = new Set<FindingOutcome>([
  "confirmed_issue",
  "false_positive",
  "overridden",
  "accepted",
]);

const VALID_SEVERITIES = new Set<FindingSeverity>([
  "info",
  "low",
  "medium",
  "high",
  "critical",
]);

const KB_UNAVAILABLE_CODES = new Set([
  "42P01",
  "42883",
  "PGRST202",
  "PGRST205",
]);

const KB_UNAVAILABLE_MESSAGE =
  "Knowledge base migration 009 is not applied yet";

interface DbErrorLike {
  message?: string | null;
  code?: string | null;
  details?: string | null;
  hint?: string | null;
}

function isFindingOutcome(value: unknown): value is FindingOutcome {
  return (
    typeof value === "string" && VALID_OUTCOMES.has(value as FindingOutcome)
  );
}

function isValidSeverity(value: unknown): value is FindingSeverity {
  return (
    typeof value === "string" && VALID_SEVERITIES.has(value as FindingSeverity)
  );
}

function normalizeLookupPath(path: string): string {
  return path
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^(?:\.\/|\/)+/, "");
}

function parseAffectedFiles(raw: Json | null | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeAuthErrorCode(
  code: string | undefined,
): KnowledgeBaseErrorCode {
  if (
    code === "invalid" ||
    code === "unauthorized" ||
    code === "not_found" ||
    code === "not_ready" ||
    code === "kb_unavailable"
  ) {
    return code;
  }
  return "db_error";
}

function isKbUnavailableError(error: DbErrorLike | null | undefined): boolean {
  if (!error) return false;
  const code = (error.code ?? "").trim().toUpperCase();
  if (KB_UNAVAILABLE_CODES.has(code)) {
    return true;
  }

  const text = [error.message, error.details, error.hint]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n");

  if (!text) return false;

  return (
    /relation\s+["']?(?:public\.)?kb_(?:failure_patterns|finding_outcomes)["']?\s+does not exist/i.test(
      text,
    ) ||
    /function\s+["']?(?:public\.)?kb_(?:predict_failure_modes|glob_to_regex)[\s(].*does not exist/i.test(
      text,
    ) ||
    /could not find the (?:table|function)\s+["']?(?:public\.)?kb_(?:failure_patterns|finding_outcomes|predict_failure_modes|glob_to_regex)/i.test(
      text,
    )
  );
}

function mapKbDbFailure(
  context: string,
  error: DbErrorLike,
  fallbackMessage: string,
): { ok: false; code: KnowledgeBaseErrorCode; error: string } {
  if (isKbUnavailableError(error)) {
    console.error(`${context} (kb_unavailable):`, error.message || error.code);
    return {
      ok: false,
      code: "kb_unavailable",
      error: KB_UNAVAILABLE_MESSAGE,
    };
  }
  console.error(`${context}:`, error.message || error);
  return {
    ok: false,
    code: "db_error",
    error: error.message || fallbackMessage,
  };
}

export async function recordFindingOutcome(input: {
  userId: string;
  analysisId: string;
  findingId: string | null;
  outcome: FindingOutcome;
  reason?: string | null;
}): Promise<ServiceResult<{ outcomeId: string; patternIds: string[] }>> {
  try {
    if (!input.userId?.trim()) {
      return { ok: false, error: "Unauthorized", code: "unauthorized" };
    }
    if (!input.analysisId?.trim()) {
      return { ok: false, error: "Analysis id is required", code: "invalid" };
    }
    if (!isFindingOutcome(input.outcome)) {
      return { ok: false, error: "Invalid finding outcome", code: "invalid" };
    }

    const reason = input.reason?.trim().slice(0, 1000) || null;

    const detail = await getAnalysisDetail(input.userId, input.analysisId, null);
    if (!detail.ok) {
      return {
        ok: false,
        error: detail.error,
        code: normalizeAuthErrorCode(detail.code),
      };
    }
    if (!detail.data) {
      return { ok: false, error: "Analysis not found", code: "not_found" };
    }
    if (detail.data.status !== "completed") {
      return {
        ok: false,
        error: "Only completed analyses can be labeled",
        code: "not_ready",
      };
    }

    const admin = createAdminClient();

    const { data: prRow, error: prError } = await admin
      .from("pull_requests")
      .select("id, repository_id")
      .eq("id", detail.data.pullRequestId)
      .maybeSingle();

    if (prError) {
      console.error("recordFindingOutcome load pull_request:", prError.message);
      return {
        ok: false,
        error: prError.message || "Failed to resolve pull request",
        code: "db_error",
      };
    }
    if (!prRow || !prRow.repository_id) {
      return { ok: false, error: "Pull request not found", code: "not_found" };
    }

    const repositoryId = prRow.repository_id;
    const pullRequestId = prRow.id;

    let findingRow: Pick<
      Tables<"analysis_findings">,
      "id" | "analysis_id" | "category" | "severity" | "title" | "affected_files"
    > | null = null;

    if (input.findingId !== null) {
      const { data: finding, error: findingError } = await admin
        .from("analysis_findings")
        .select("id, analysis_id, category, severity, title, affected_files")
        .eq("id", input.findingId)
        .maybeSingle();

      if (findingError) {
        console.error(
          "recordFindingOutcome load finding:",
          findingError.message,
        );
        return {
          ok: false,
          error: findingError.message || "Failed to load finding",
          code: "db_error",
        };
      }
      if (!finding || finding.analysis_id !== input.analysisId) {
        return { ok: false, error: "Finding not found", code: "not_found" };
      }
      findingRow = finding;
    }

    // Check existing reviewer label first so we detect kb_unavailable early
    // and avoid double-counting when the same reviewer re-saves confirmed_issue.
    const existingOutcomeQuery =
      input.findingId !== null
        ? admin
            .from("kb_finding_outcomes")
            .select("id, outcome, pattern_id")
            .eq("finding_id", input.findingId)
            .eq("reviewer_user_id", input.userId)
            .maybeSingle()
        : admin
            .from("kb_finding_outcomes")
            .select("id, outcome, pattern_id")
            .eq("analysis_id", input.analysisId)
            .is("finding_id", null)
            .eq("reviewer_user_id", input.userId)
            .maybeSingle();

    const { data: existingOutcome, error: existingOutcomeError } =
      await existingOutcomeQuery;

    if (existingOutcomeError) {
      return mapKbDbFailure(
        "recordFindingOutcome lookup outcome",
        existingOutcomeError,
        "Failed to load existing finding outcome",
      );
    }

    const alreadyConfirmedByReviewer =
      existingOutcome?.outcome === "confirmed_issue";

    const affectedPaths = findingRow
      ? parseAffectedFiles(findingRow.affected_files)
      : [];

    const patternIds: string[] = [];
    const now = new Date().toISOString();

    if (findingRow && affectedPaths.length > 0) {
      const fileCategoryByPath = new Map<string, string>();
      for (const file of detail.data.changedFiles) {
        if (file.path && file.category) {
          fileCategoryByPath.set(file.path, file.category);
          fileCategoryByPath.set(normalizeLookupPath(file.path), file.category);
        }
      }

      const { data: changedFileRows } = await admin
        .from("analysis_changed_files")
        .select("path, category")
        .eq("analysis_id", input.analysisId);

      for (const file of changedFileRows ?? []) {
        if (file.path && file.category) {
          fileCategoryByPath.set(file.path, file.category);
          fileCategoryByPath.set(normalizeLookupPath(file.path), file.category);
        }
      }

      const patternSpecs = new Map<
        string,
        { patternKey: string; pathGlob: string; fileCategory: string }
      >();

      for (const filePath of affectedPaths) {
        const pathGlob = deriveFailureGlob(filePath);
        const fileCategory =
          fileCategoryByPath.get(filePath) ??
          fileCategoryByPath.get(normalizeLookupPath(filePath)) ??
          "unknown";
        const patternKey = buildPatternKey({
          pathGlob,
          fileCategory,
          findingCategory: findingRow.category,
        });
        if (!patternSpecs.has(patternKey)) {
          patternSpecs.set(patternKey, { patternKey, pathGlob, fileCategory });
        }
      }

      for (const spec of patternSpecs.values()) {
        const { data: existingPattern, error: selectPatternError } = await admin
          .from("kb_failure_patterns")
          .select("id, occurrence_count")
          .eq("repository_id", repositoryId)
          .eq("pattern_key", spec.patternKey)
          .maybeSingle();

        if (selectPatternError) {
          return mapKbDbFailure(
            "recordFindingOutcome lookup pattern",
            selectPatternError,
            "Failed to look up failure pattern",
          );
        }

        if (input.outcome === "confirmed_issue") {
          if (existingPattern) {
            if (!alreadyConfirmedByReviewer) {
              const { error: updatePatternError } = await admin
                .from("kb_failure_patterns")
                .update({
                  occurrence_count: existingPattern.occurrence_count + 1,
                  last_seen_at: now,
                })
                .eq("id", existingPattern.id);

              if (updatePatternError) {
                return mapKbDbFailure(
                  "recordFindingOutcome increment pattern",
                  updatePatternError,
                  "Failed to update failure pattern",
                );
              }
            }
            patternIds.push(existingPattern.id);
          } else {
            const failureMode =
              findingRow.title.trim().slice(0, 1000) || "Reported finding";
            const typicalSeverity = isValidSeverity(findingRow.severity)
              ? findingRow.severity
              : null;

            const { data: insertedPattern, error: insertPatternError } =
              await admin
                .from("kb_failure_patterns")
                .insert({
                  repository_id: repositoryId,
                  pattern_key: spec.patternKey,
                  path_glob: spec.pathGlob,
                  file_category: spec.fileCategory,
                  finding_category: findingRow.category,
                  failure_mode: failureMode,
                  typical_severity: typicalSeverity,
                  status: "active",
                  occurrence_count: 1,
                  first_seen_at: now,
                  last_seen_at: now,
                  source_analysis_id: input.analysisId,
                })
                .select("id")
                .single();

            if (insertPatternError) {
              // Handle concurrent insert on (repository_id, pattern_key)
              if (insertPatternError.code === "23505") {
                const { data: racedPattern, error: racedSelectError } =
                  await admin
                    .from("kb_failure_patterns")
                    .select("id, occurrence_count")
                    .eq("repository_id", repositoryId)
                    .eq("pattern_key", spec.patternKey)
                    .maybeSingle();

                if (racedSelectError || !racedPattern) {
                  return mapKbDbFailure(
                    "recordFindingOutcome reselect pattern",
                    racedSelectError ?? insertPatternError,
                    "Failed to resolve failure pattern",
                  );
                }

                if (!alreadyConfirmedByReviewer) {
                  const { error: racedUpdateError } = await admin
                    .from("kb_failure_patterns")
                    .update({
                      occurrence_count: racedPattern.occurrence_count + 1,
                      last_seen_at: now,
                    })
                    .eq("id", racedPattern.id);

                  if (racedUpdateError) {
                    return mapKbDbFailure(
                      "recordFindingOutcome increment raced pattern",
                      racedUpdateError,
                      "Failed to update failure pattern",
                    );
                  }
                }
                patternIds.push(racedPattern.id);
              } else {
                return mapKbDbFailure(
                  "recordFindingOutcome insert pattern",
                  insertPatternError,
                  "Failed to create failure pattern",
                );
              }
            } else if (insertedPattern) {
              patternIds.push(insertedPattern.id);
            }
          }
        } else if (existingPattern) {
          // Non-confirmed outcomes never create patterns, only link existing ones.
          // If this reviewer previously confirmed the finding, undo their contribution.
          if (alreadyConfirmedByReviewer) {
            const nextCount = Math.max(0, existingPattern.occurrence_count - 1);
            const { error: decrementPatternError } = await admin
              .from("kb_failure_patterns")
              .update({
                occurrence_count: nextCount,
              })
              .eq("id", existingPattern.id);

            if (decrementPatternError) {
              return mapKbDbFailure(
                "recordFindingOutcome decrement pattern",
                decrementPatternError,
                "Failed to update failure pattern",
              );
            }
          }
          patternIds.push(existingPattern.id);
        }
      }
    }

    const primaryPatternId = patternIds[0] ?? null;
    const snapshotSeverity =
      findingRow && isValidSeverity(findingRow.severity)
        ? findingRow.severity
        : null;

    let outcomeId: string;

    if (existingOutcome) {
      const { data: updatedOutcome, error: updateOutcomeError } = await admin
        .from("kb_finding_outcomes")
        .update({
          pattern_id: primaryPatternId,
          outcome: input.outcome,
          source: "reviewer_label",
          reason,
          finding_category: findingRow?.category ?? null,
          finding_severity: snapshotSeverity,
          finding_title: findingRow?.title ?? null,
          affected_paths: affectedPaths,
        })
        .eq("id", existingOutcome.id)
        .select("id")
        .single();

      if (updateOutcomeError || !updatedOutcome) {
        return mapKbDbFailure(
          "recordFindingOutcome update outcome",
          updateOutcomeError ?? { message: "Failed to update finding outcome" },
          "Failed to update finding outcome",
        );
      }
      outcomeId = updatedOutcome.id;
    } else {
      const { data: insertedOutcome, error: insertOutcomeError } = await admin
        .from("kb_finding_outcomes")
        .insert({
          repository_id: repositoryId,
          analysis_id: input.analysisId,
          finding_id: input.findingId,
          pull_request_id: pullRequestId,
          pattern_id: primaryPatternId,
          outcome: input.outcome,
          source: "reviewer_label",
          reason,
          reviewer_user_id: input.userId,
          finding_category: findingRow?.category ?? null,
          finding_severity: snapshotSeverity,
          finding_title: findingRow?.title ?? null,
          affected_paths: affectedPaths,
        })
        .select("id")
        .single();

      if (insertOutcomeError || !insertedOutcome) {
        return mapKbDbFailure(
          "recordFindingOutcome insert outcome",
          insertOutcomeError ?? { message: "Failed to record finding outcome" },
          "Failed to record finding outcome",
        );
      }
      outcomeId = insertedOutcome.id;
    }

    return {
      ok: true,
      data: {
        outcomeId,
        patternIds,
      },
    };
  } catch (err) {
    console.error("recordFindingOutcome unexpected:", err);
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : "Failed to record finding outcome",
      code: "db_error",
    };
  }
}

export async function listFindingOutcomes(
  userId: string,
  analysisId: string,
): Promise<ServiceResult<Record<string, FindingOutcome>>> {
  try {
    if (!userId?.trim()) {
      return { ok: false, error: "Unauthorized", code: "unauthorized" };
    }
    if (!analysisId?.trim()) {
      return { ok: false, error: "Analysis id is required", code: "invalid" };
    }

    const detail = await getAnalysisDetail(userId, analysisId, null);
    if (!detail.ok) {
      return {
        ok: false,
        error: detail.error,
        code: normalizeAuthErrorCode(detail.code),
      };
    }
    if (!detail.data) {
      return { ok: false, error: "Analysis not found", code: "not_found" };
    }

    const admin = createAdminClient();
    const { data, error } = await admin
      .from("kb_finding_outcomes")
      .select("finding_id, outcome")
      .eq("analysis_id", analysisId)
      .eq("reviewer_user_id", userId);

    if (error) {
      if (isKbUnavailableError(error)) {
        console.error(
          "listFindingOutcomes (kb_unavailable):",
          error.message || error.code,
        );
        return { ok: true, data: {} };
      }
      console.error("listFindingOutcomes:", error.message || error);
      return {
        ok: false,
        error: error.message || "Failed to load finding outcomes",
        code: "db_error",
      };
    }

    const outcomes: Record<string, FindingOutcome> = {};
    for (const row of data ?? []) {
      if (typeof row.finding_id === "string" && isFindingOutcome(row.outcome)) {
        outcomes[row.finding_id] = row.outcome;
      }
    }

    return { ok: true, data: outcomes };
  } catch (err) {
    console.error("listFindingOutcomes unexpected:", err);
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : "Failed to load finding outcomes",
      code: "db_error",
    };
  }
}

export async function predictFailureModesAdmin(
  repositoryId: string,
  paths: string[],
): Promise<KbPredictedFailureMode[]> {
  if (!repositoryId?.trim() || !Array.isArray(paths) || paths.length === 0) {
    return [];
  }

  const uniquePaths = Array.from(
    new Set(
      paths
        .filter((p): p is string => typeof p === "string")
        .map((p) => p.trim())
        .filter(Boolean),
    ),
  );

  if (uniquePaths.length === 0) {
    return [];
  }

  try {
    const admin = createAdminClient();
    const { data, error } = await admin.rpc("kb_predict_failure_modes", {
      p_repository_id: repositoryId,
      p_paths: uniquePaths,
      p_min_occurrences: 1,
      p_limit: 20,
    });

    if (error) {
      console.error(
        "predictFailureModesAdmin:",
        error.message || error.code || error,
      );
      return [];
    }

    if (!Array.isArray(data)) {
      return [];
    }

    return data.map((row) => ({
      patternId: String(row.pattern_id),
      pathGlob: String(row.path_glob),
      matchedPaths: Array.isArray(row.matched_paths)
        ? row.matched_paths.filter((p): p is string => typeof p === "string")
        : [],
      findingCategory: String(row.finding_category),
      fileCategory: String(row.file_category),
      riskArea: typeof row.risk_area === "string" ? row.risk_area : null,
      failureMode: String(row.failure_mode),
      typicalSeverity: isValidSeverity(row.typical_severity)
        ? row.typical_severity
        : null,
      occurrenceCount: Number(row.occurrence_count) || 0,
      confirmedCount: Number(row.confirmed_count) || 0,
      falsePositiveCount: Number(row.false_positive_count) || 0,
      likelihoodScore: Number(row.likelihood_score) || 0,
    }));
  } catch (err) {
    console.error("predictFailureModesAdmin unexpected:", err);
    return [];
  }
}
