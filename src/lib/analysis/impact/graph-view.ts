/**
 * Pure, framework-free view model for the PR Impact Graph.
 *
 * Transforms `ImpactGraphData` into deterministically positioned nodes,
 * emphasized edges, summary counts, and human-readable notices, grouping
 * indirect dependents by directory when the graph exceeds `maxNodes`.
 */

import type {
  ImpactGraphData,
  ImpactGraphEdge,
  ImpactGraphNode,
} from "@/lib/analysis/impact/impact-graph";

export const DEFAULT_MAX_NODES = 150;
export const TIER_SPACING_X = 280;
export const MAX_ROWS_PER_SUBCOLUMN = 12;
export const SUBCOLUMN_SPACING_X = 240;
export const NODE_WIDTH = 230;
export const TIER_GAP_X = 120;
export const ROW_SPACING_Y = 64;

export type ImpactGraphViewStatus = "empty" | "ok" | "truncated";

export type ViewTier = 0 | 1 | 2 | 3;

export type ViewNodeKind = "changed" | "direct" | "indirect" | "group";

export type ViewEdgeEmphasis = "primary" | "secondary" | "cycle";

export interface ViewNode {
  id: string;
  label: string;
  path: string;
  tier: ViewTier;
  kind: ViewNodeKind;
  isRoute: boolean;
  x: number;
  y: number;
  memberCount?: number;
}

export interface ViewEdge {
  id: string;
  source: string;
  target: string;
  emphasis: ViewEdgeEmphasis;
}

export interface ImpactGraphViewCounts {
  changed: number;
  direct: number;
  indirect: number;
  routes: number;
}

export interface ImpactGraphView {
  status: ImpactGraphViewStatus;
  nodes: ViewNode[];
  edges: ViewEdge[];
  notices: string[];
  counts: ImpactGraphViewCounts;
}

export interface BuildImpactGraphViewOptions {
  maxNodes?: number;
}

interface UnpositionedNode {
  directory: string;
  id: string;
  label: string;
  path: string;
  tier: ViewTier;
  kind: ViewNodeKind;
  isRoute: boolean;
  memberCount?: number;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const EMPHASIS_PRIORITY: Record<ViewEdgeEmphasis, number> = {
  secondary: 0,
  primary: 1,
  cycle: 2,
};

function mapCategoryToKind(
  category: ImpactGraphNode["category"],
): Exclude<ViewNodeKind, "group"> {
  switch (category) {
    case "changed":
      return "changed";
    case "direct_dependent":
      return "direct";
    case "indirect_dependent":
      return "indirect";
  }
}

function classifyEdgeEmphasis(edge: ImpactGraphEdge): ViewEdgeEmphasis {
  if (edge.isCycleEdge) return "cycle";
  if (
    edge.structuralRole === "primary" ||
    edge.structuralRole === "multi_origin" ||
    edge.structuralRole === "changed_to_changed"
  ) {
    return "primary";
  }
  return "secondary";
}

export function buildImpactGraphView(
  graph: ImpactGraphData | null,
  opts?: BuildImpactGraphViewOptions,
): ImpactGraphView {
  if (!graph || graph.nodes.length === 0) {
    return {
      status: "empty",
      nodes: [],
      edges: [],
      notices: ["No impact graph is available for this analysis."],
      counts: {
        changed: 0,
        direct: 0,
        indirect: 0,
        routes: 0,
      },
    };
  }

  const maxNodes = opts?.maxNodes ?? DEFAULT_MAX_NODES;
  const counts: ImpactGraphViewCounts = {
    changed: 0,
    direct: 0,
    indirect: 0,
    routes: 0,
  };

  for (const node of graph.nodes) {
    if (node.category === "changed") counts.changed += 1;
    else if (node.category === "direct_dependent") counts.direct += 1;
    else if (node.category === "indirect_dependent") counts.indirect += 1;
    if (node.isRoute) counts.routes += 1;
  }

  const shouldTruncate = graph.nodes.length > maxNodes;
  const unpositioned: UnpositionedNode[] = [];
  const idRemap = new Map<string, string>();
  let groupedIndirectCount = 0;
  let groupCount = 0;

  if (!shouldTruncate) {
    for (const node of graph.nodes) {
      unpositioned.push({
        directory: node.directory,
        id: node.id,
        label: node.label,
        path: node.path,
        tier: node.depth,
        kind: mapCategoryToKind(node.category),
        isRoute: node.isRoute,
      });
    }
  } else {
    const indirectByDir = new Map<string, ImpactGraphNode[]>();

    for (const node of graph.nodes) {
      if (node.category === "indirect_dependent") {
        let bucket = indirectByDir.get(node.directory);
        if (!bucket) {
          bucket = [];
          indirectByDir.set(node.directory, bucket);
        }
        bucket.push(node);
      } else {
        unpositioned.push({
          directory: node.directory,
          id: node.id,
          label: node.label,
          path: node.path,
          tier: node.depth,
          kind: mapCategoryToKind(node.category),
          isRoute: node.isRoute,
        });
      }
    }

    const sortedDirs = [...indirectByDir.keys()].sort(cmp);
    groupCount = sortedDirs.length;

    for (const directory of sortedDirs) {
      const members = indirectByDir.get(directory);
      if (!members || members.length === 0) continue;

      const groupId = `group:${directory}`;
      groupedIndirectCount += members.length;

      let minTier: ViewTier = members[0].depth;
      let hasRoute = false;
      for (const member of members) {
        idRemap.set(member.id, groupId);
        if (member.depth < minTier) minTier = member.depth;
        if (member.isRoute) hasRoute = true;
      }

      unpositioned.push({
        directory,
        id: groupId,
        label: directory || "(root)",
        path: directory,
        tier: minTier,
        kind: "group",
        isRoute: hasRoute,
        memberCount: members.length,
      });
    }
  }

  const tiers: Record<ViewTier, UnpositionedNode[]> = {
    0: [],
    1: [],
    2: [],
    3: [],
  };

  for (const item of unpositioned) {
    tiers[item.tier].push(item);
  }

  const nodes: ViewNode[] = [];
  const tierOrder: readonly ViewTier[] = [0, 1, 2, 3];
  let nextTierX = 0;

  for (const tier of tierOrder) {
    const tierItems = tiers[tier];
    if (tierItems.length === 0) continue;

    tierItems.sort(
      (a, b) =>
        cmp(a.directory, b.directory) ||
        cmp(a.label, b.label) ||
        cmp(a.id, b.id),
    );

    const subColumns = Math.max(
      1,
      Math.ceil(tierItems.length / MAX_ROWS_PER_SUBCOLUMN),
    );
    const rowsPerSubColumn = Math.ceil(tierItems.length / subColumns);
    const tierStartX = nextTierX;

    for (let indexInTier = 0; indexInTier < tierItems.length; indexInTier += 1) {
      const item = tierItems[indexInTier];
      const subColumn = Math.floor(indexInTier / rowsPerSubColumn);
      const row = indexInTier % rowsPerSubColumn;
      const viewNode: ViewNode = {
        id: item.id,
        label: item.label,
        path: item.path,
        tier: item.tier,
        kind: item.kind,
        isRoute: item.isRoute,
        x: tierStartX + subColumn * SUBCOLUMN_SPACING_X,
        y: row * ROW_SPACING_Y,
      };
      if (item.memberCount !== undefined) {
        viewNode.memberCount = item.memberCount;
      }
      nodes.push(viewNode);
    }

    const tierWidth = (subColumns - 1) * SUBCOLUMN_SPACING_X + NODE_WIDTH;
    nextTierX = tierStartX + tierWidth + TIER_GAP_X;
  }

  const validNodeIds = new Set(nodes.map((n) => n.id));
  const grouped = groupCount > 0;
  const edges: ViewEdge[] = [];

  if (!grouped) {
    for (const edge of graph.edges) {
      if (!validNodeIds.has(edge.from) || !validNodeIds.has(edge.to)) continue;
      edges.push({
        id: edge.id,
        source: edge.from,
        target: edge.to,
        emphasis: classifyEdgeEmphasis(edge),
      });
    }
    edges.sort(
      (a, b) =>
        cmp(a.source, b.source) || cmp(a.target, b.target) || cmp(a.id, b.id),
    );
  } else {
    const deduped = new Map<string, ViewEdge>();
    for (const edge of graph.edges) {
      const source = idRemap.get(edge.from) ?? edge.from;
      const target = idRemap.get(edge.to) ?? edge.to;
      if (source === target) continue;
      if (!validNodeIds.has(source) || !validNodeIds.has(target)) continue;

      const edgeId = `${source}->${target}`;
      const emphasis = classifyEdgeEmphasis(edge);
      const existing = deduped.get(edgeId);
      if (!existing) {
        deduped.set(edgeId, { id: edgeId, source, target, emphasis });
      } else if (EMPHASIS_PRIORITY[emphasis] > EMPHASIS_PRIORITY[existing.emphasis]) {
        existing.emphasis = emphasis;
      }
    }
    edges.push(
      ...[...deduped.values()].sort(
        (a, b) =>
          cmp(a.source, b.source) || cmp(a.target, b.target) || cmp(a.id, b.id),
      ),
    );
  }

  const notices: string[] = [];
  const { metadata } = graph;

  if (metadata.truncatedFileScan) {
    notices.push(
      "Repository file scan was truncated; some dependents may not be shown.",
    );
  }
  if (metadata.edgesTruncated) {
    if (metadata.omittedEdgesTotal > 0) {
      notices.push(
        `Edge limit reached; ${metadata.omittedEdgesTotal} ${metadata.omittedEdgesTotal === 1 ? "edge was" : "edges were"} omitted from the graph.`,
      );
    } else {
      notices.push(
        "Edge limit reached; some dependency edges were omitted from the graph.",
      );
    }
  }
  if (metadata.fetchErrorCount > 0) {
    notices.push(
      `${metadata.fetchErrorCount} source ${metadata.fetchErrorCount === 1 ? "file" : "files"} could not be fetched during analysis.`,
    );
  }
  if (metadata.unmappedChangedFiles.length > 0) {
    const count = metadata.unmappedChangedFiles.length;
    notices.push(
      `${count} changed ${count === 1 ? "file was" : "files were"} not mapped in the import graph.`,
    );
  }
  if (grouped) {
    notices.push(
      `Grouped ${groupedIndirectCount} indirect ${groupedIndirectCount === 1 ? "dependent" : "dependents"} into ${groupCount} directory ${groupCount === 1 ? "group" : "groups"} (exceeded ${maxNodes}-node limit).`,
    );
  }

  return {
    status: shouldTruncate ? "truncated" : "ok",
    nodes,
    edges,
    notices,
    counts,
  };
}
