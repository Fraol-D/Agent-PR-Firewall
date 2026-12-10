/**
 * Pure, client-safe helper that maps persisted knowledge-base failure patterns
 * onto all nodes of an Impact Graph (changed files, direct dependents, and
 * indirect dependents).
 *
 * Informational / visual evidence only: never alters risk, findings, or merge
 * decisions.
 */

import type { ImpactGraphData } from "@/lib/analysis/impact/impact-graph";
import { globToRegExp } from "@/lib/analysis/knowledge-base/glob";
import type { KbPredictedFailureMode } from "@/lib/analysis/types";

export const MAX_PREDICTED_GRAPH_NODES = 200;

export interface GraphNodePredictionPattern {
  patternId: string;
  pathGlob: string;
  failureMode: string;
  occurrenceCount: number;
  likelihoodScore: number;
}

export interface GraphNodePrediction {
  path: string;
  patterns: GraphNodePredictionPattern[];
  maxLikelihood: number;
  isChanged: boolean;
}

export interface GraphPredictionSummary {
  total: number;
  changed: number;
  dependents: number;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Match every node in `graph` against `matches` using `globToRegExp`.
 *
 * Returns a deterministic record keyed by node path, capped at 200 predicted
 * nodes (keeping highest `maxLikelihood`, then lexicographical `path` order).
 */
export function computeGraphPredictions(
  graph: ImpactGraphData | null,
  matches: KbPredictedFailureMode[],
): Record<string, GraphNodePrediction> {
  if (!graph || graph.nodes.length === 0 || !matches || matches.length === 0) {
    return {};
  }

  const compiled: Array<{
    regex: RegExp;
    pattern: GraphNodePredictionPattern;
  }> = [];

  for (const match of matches) {
    if (!match.pathGlob) continue;
    compiled.push({
      regex: globToRegExp(match.pathGlob),
      pattern: {
        patternId: match.patternId,
        pathGlob: match.pathGlob,
        failureMode: match.failureMode,
        occurrenceCount: match.occurrenceCount,
        likelihoodScore: match.likelihoodScore,
      },
    });
  }

  if (compiled.length === 0) {
    return {};
  }

  const predicted: GraphNodePrediction[] = [];
  const seenPaths = new Set<string>();

  for (const node of graph.nodes) {
    if (!node.path || seenPaths.has(node.path)) continue;

    const matchedPatterns: GraphNodePredictionPattern[] = [];
    let maxLikelihood = Number.NEGATIVE_INFINITY;

    for (const entry of compiled) {
      if (entry.regex.test(node.path)) {
        matchedPatterns.push(entry.pattern);
        if (entry.pattern.likelihoodScore > maxLikelihood) {
          maxLikelihood = entry.pattern.likelihoodScore;
        }
      }
    }

    if (matchedPatterns.length === 0) continue;

    seenPaths.add(node.path);
    matchedPatterns.sort(
      (a, b) =>
        b.likelihoodScore - a.likelihoodScore ||
        b.occurrenceCount - a.occurrenceCount ||
        cmp(a.patternId, b.patternId),
    );

    predicted.push({
      path: node.path,
      patterns: matchedPatterns,
      maxLikelihood,
      isChanged: node.category === "changed",
    });
  }

  if (predicted.length === 0) {
    return {};
  }

  predicted.sort(
    (a, b) => b.maxLikelihood - a.maxLikelihood || cmp(a.path, b.path),
  );

  const capped = predicted.slice(0, MAX_PREDICTED_GRAPH_NODES);
  const result: Record<string, GraphNodePrediction> = {};
  for (const item of capped) {
    result[item.path] = item;
  }
  return result;
}

export function predictionSummary(
  predictions: Record<string, GraphNodePrediction>,
): GraphPredictionSummary {
  let total = 0;
  let changed = 0;
  let dependents = 0;

  for (const item of Object.values(predictions)) {
    total += 1;
    if (item.isChanged) {
      changed += 1;
    } else {
      dependents += 1;
    }
  }

  return { total, changed, dependents };
}
