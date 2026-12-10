/**
 * JSON object written to analyses.context_stats when an analysis completes.
 * The impact summary stays intact and the graph is nested at impact.graph.
 */

import type { DecisionEngineResult } from "@/lib/analysis/decision-engine";
import type { ImpactAnalysisResult } from "@/lib/analysis/impact";
import type {
  AnalysisContext,
  KbPredictedFailureMode,
} from "@/lib/analysis/types";
import type { IntentScopeResult } from "@/lib/analysis/scope/types";

const MAX_KB_PERSISTED_MATCHES = 20;
const MAX_KB_MATCHED_PATHS = 10;

export interface PersistedContextStatsInput {
  contextStats: AnalysisContext["stats"];
  baseSha: string;
  headSha: string;
  intentScope: IntentScopeResult;
  decisionEngine: DecisionEngineResult;
  impact: ImpactAnalysisResult;
  knowledgeBase?: {
    matches: KbPredictedFailureMode[];
  };
}

export function buildPersistedContextStats(
  input: PersistedContextStatsInput,
): Record<string, unknown> {
  const persisted: Record<string, unknown> = {
    ...input.contextStats,
    baseSha: input.baseSha,
    headSha: input.headSha,
    intentScope: input.intentScope,
    decisionEngine: input.decisionEngine,
    impact: {
      classification: input.impact.impactClassification,
      confidence: input.impact.confidence,
      explanation: input.impact.explanation,
      directDependents: input.impact.directDependencyCount,
      totalDependents: input.impact.totalDependencyCount,
      routes: input.impact.affectedRoutes,
      graphMeta: input.impact.graphMeta,
      graph: input.impact.impactGraph,
    },
  };

  if (input.knowledgeBase) {
    persisted.knowledgeBase = {
      matches: input.knowledgeBase.matches
        .slice(0, MAX_KB_PERSISTED_MATCHES)
        .map((match) => ({
          ...match,
          matchedPaths: match.matchedPaths.slice(0, MAX_KB_MATCHED_PATHS),
        })),
    };
  }

  return persisted;
}
