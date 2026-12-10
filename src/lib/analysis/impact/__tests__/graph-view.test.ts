/**
 * Tests for the framework-free PR Impact Graph view model (`graph-view.ts`).
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/lib/analysis/impact/__tests__/graph-view.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildImpactGraphView,
  MAX_ROWS_PER_SUBCOLUMN,
  NODE_WIDTH,
  SUBCOLUMN_SPACING_X,
  TIER_GAP_X,
} from "@/lib/analysis/impact/graph-view";
import type { ImpactGraphData } from "@/lib/analysis/impact/impact-graph";

const FIXTURES_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

const FIXTURES = [
  {
    name: "veris-leaf-pr.impact-graph.json",
    expectedNodes: 7,
    expectedEdges: 8,
  },
  {
    name: "veris-tenant-isolation-pr.impact-graph.json",
    expectedNodes: 27,
    expectedEdges: 46,
  },
  {
    name: "veris-types-wide-pr.impact-graph.json",
    expectedNodes: 48,
    expectedEdges: 111,
  },
] as const;

function loadFixture(filename: string): ImpactGraphData {
  const raw = readFileSync(path.join(FIXTURES_DIR, filename), "utf8");
  return JSON.parse(raw) as ImpactGraphData;
}

describe("buildImpactGraphView", () => {
  test("returns empty view when graph is null or has no nodes", () => {
    const expected = {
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

    assert.deepEqual(buildImpactGraphView(null), expected);

    const leaf = loadFixture("veris-leaf-pr.impact-graph.json");
    const emptyGraph: ImpactGraphData = {
      ...leaf,
      nodes: [],
      edges: [],
    };
    assert.deepEqual(buildImpactGraphView(emptyGraph), expected);
  });

  for (const fixtureSpec of FIXTURES) {
    test(`preserves counts, determinism, layout, and valid edges for ${fixtureSpec.name}`, () => {
      const fixture = loadFixture(fixtureSpec.name);
      const first = buildImpactGraphView(fixture);
      const second = buildImpactGraphView(fixture);

      assert.equal(first.status, "ok");
      assert.equal(first.nodes.length, fixtureSpec.expectedNodes);
      assert.equal(first.nodes.length, fixture.nodes.length);
      assert.equal(first.edges.length, fixtureSpec.expectedEdges);
      assert.equal(first.edges.length, fixture.edges.length);
      assert.deepEqual(first.notices, []);

      assert.deepEqual(first, second);

      assert.deepEqual(first.counts, {
        changed: fixture.nodes.filter((n) => n.category === "changed").length,
        direct: fixture.nodes.filter((n) => n.category === "direct_dependent").length,
        indirect: fixture.nodes.filter((n) => n.category === "indirect_dependent").length,
        routes: fixture.nodes.filter((n) => n.isRoute).length,
      });

      const nodeIds = new Set(first.nodes.map((n) => n.id));
      for (const edge of first.edges) {
        assert.ok(nodeIds.has(edge.source), `missing source node: ${edge.source}`);
        assert.ok(nodeIds.has(edge.target), `missing target node: ${edge.target}`);
      }

      const seenPositions = new Set<string>();
      const nodesByTier = new Map<number, typeof first.nodes>();
      for (const node of first.nodes) {
        assert.equal(node.memberCount, undefined);

        const posKey = `${node.x},${node.y}`;
        assert.equal(
          seenPositions.has(posKey),
          false,
          `duplicate node position ${posKey} for ${node.id}`,
        );
        seenPositions.add(posKey);

        const tierNodes = nodesByTier.get(node.tier);
        if (tierNodes) {
          tierNodes.push(node);
        } else {
          nodesByTier.set(node.tier, [node]);
        }
      }

      const sortedTiers = [...nodesByTier.keys()].sort((a, b) => a - b);
      assert.ok(sortedTiers.length > 0, "expected at least one populated tier");

      const firstTierNodes = nodesByTier.get(sortedTiers[0]) ?? [];
      assert.ok(firstTierNodes.length > 0);
      assert.equal(
        Math.min(...firstTierNodes.map((n) => n.x)),
        0,
        "expected first tier to start at x = 0",
      );

      for (const tier of sortedTiers) {
        const tierNodes = nodesByTier.get(tier) ?? [];
        const subColumnsByX = new Map<number, typeof first.nodes>();
        for (const node of tierNodes) {
          const col = subColumnsByX.get(node.x);
          if (col) {
            col.push(node);
          } else {
            subColumnsByX.set(node.x, [node]);
          }
        }

        if (tierNodes.length <= MAX_ROWS_PER_SUBCOLUMN) {
          assert.equal(
            subColumnsByX.size,
            1,
            `expected tier ${tier} with ${tierNodes.length} nodes to occupy 1 column`,
          );
        }

        for (const [colX, colNodes] of subColumnsByX) {
          assert.ok(
            colNodes.length <= MAX_ROWS_PER_SUBCOLUMN,
            `tier ${tier} sub-column x=${colX} exceeded ${MAX_ROWS_PER_SUBCOLUMN} rows (${colNodes.length})`,
          );
        }
      }

      for (let i = 0; i < sortedTiers.length - 1; i += 1) {
        const prevTier = sortedTiers[i];
        const nextTier = sortedTiers[i + 1];
        const prevTierNodes = nodesByTier.get(prevTier) ?? [];
        const nextTierNodes = nodesByTier.get(nextTier) ?? [];
        const prevMaxX = Math.max(...prevTierNodes.map((n) => n.x));
        const nextMinX = Math.min(...nextTierNodes.map((n) => n.x));
        assert.ok(
          prevMaxX < nextMinX,
          `expected all tier ${prevTier} nodes (max x=${prevMaxX}) to be left of tier ${nextTier} nodes (min x=${nextMinX})`,
        );
      }
    });
  }

  test("truncates and groups indirect nodes by directory when exceeding maxNodes", () => {
    const wide = loadFixture("veris-types-wide-pr.impact-graph.json");
    const first = buildImpactGraphView(wide, { maxNodes: 10 });
    const second = buildImpactGraphView(wide, { maxNodes: 10 });

    assert.equal(first.status, "truncated");
    assert.deepEqual(first, second);

    const changedNodes = first.nodes.filter((n) => n.kind === "changed");
    const directNodes = first.nodes.filter((n) => n.kind === "direct");
    const indirectNodes = first.nodes.filter((n) => n.kind === "indirect");
    const groupNodes = first.nodes.filter((n) => n.kind === "group");

    assert.equal(changedNodes.length, first.counts.changed);
    assert.equal(directNodes.length, first.counts.direct);
    assert.equal(indirectNodes.length, 0);
    assert.ok(groupNodes.length >= 1, "expected at least one group node");

    let groupedMembersTotal = 0;
    for (const group of groupNodes) {
      assert.ok(group.id.startsWith("group:"), `unexpected group id: ${group.id}`);
      assert.ok(
        typeof group.memberCount === "number" && group.memberCount >= 1,
        `expected positive memberCount for ${group.id}`,
      );
      groupedMembersTotal += group.memberCount;
    }
    assert.equal(groupedMembersTotal, first.counts.indirect);

    const analysisGroup = groupNodes.find((g) => g.id === "group:src/lib/analysis");
    assert.ok(analysisGroup, "expected group:src/lib/analysis");
    assert.equal(analysisGroup.memberCount, 4);
    assert.equal(analysisGroup.tier, 2);

    const nodeIds = new Set(first.nodes.map((n) => n.id));
    const seenEdgePairs = new Set<string>();
    for (const edge of first.edges) {
      assert.ok(nodeIds.has(edge.source), `dangling edge source: ${edge.source}`);
      assert.ok(nodeIds.has(edge.target), `dangling edge target: ${edge.target}`);
      assert.notEqual(edge.source, edge.target, `unexpected self-loop: ${edge.id}`);
      const pairKey = `${edge.source}->${edge.target}`;
      assert.equal(seenEdgePairs.has(pairKey), false, `duplicate edge: ${pairKey}`);
      seenEdgePairs.add(pairKey);
    }

    assert.ok(
      first.notices.length >= 1,
      "expected a human-readable notice when grouping occurred",
    );
  });

  test("maps edge emphasis and metadata notices", () => {
    const leaf = loadFixture("veris-leaf-pr.impact-graph.json");
    const mutated: ImpactGraphData = {
      ...leaf,
      edges: leaf.edges.map((edge, idx) => {
        if (idx === 0) return { ...edge, isCycleEdge: true, structuralRole: "primary" };
        if (idx === 1) return { ...edge, structuralRole: "multi_origin" };
        if (idx === 2) return { ...edge, structuralRole: "changed_to_changed" };
        return edge;
      }),
      metadata: {
        ...leaf.metadata,
        truncatedFileScan: true,
        edgesTruncated: true,
        omittedEdgesTotal: 5,
        fetchErrorCount: 2,
        unmappedChangedFiles: ["README.md"],
      },
    };

    const view = buildImpactGraphView(mutated);
    const byId = new Map(view.edges.map((e) => [e.id, e]));

    assert.equal(byId.get(mutated.edges[0].id)?.emphasis, "cycle");
    assert.equal(byId.get(mutated.edges[1].id)?.emphasis, "primary");
    assert.equal(byId.get(mutated.edges[2].id)?.emphasis, "primary");
    assert.equal(
      byId.get("src/components/layout/dashboard-sidebar.tsx->src/components/layout/dashboard-header.tsx")?.emphasis,
      "secondary",
    );

    assert.equal(view.notices.length, 4);
    for (const notice of view.notices) {
      assert.equal(typeof notice, "string");
      assert.ok(notice.trim().length > 0);
    }
  });

  test("wraps large tiers into sub-columns capped at MAX_ROWS_PER_SUBCOLUMN", () => {
    const leaf = loadFixture("veris-leaf-pr.impact-graph.json");
    const originNode = leaf.nodes[0];
    const directTemplate = leaf.nodes[1];
    const indirectTemplate = leaf.nodes[5];

    const directNodes = Array.from({ length: 30 }, (_, index) => {
      const padded = String(index + 1).padStart(2, "0");
      const id = `src/features/mod-${padded}.ts`;
      return {
        ...directTemplate,
        id,
        path: id,
        label: `mod-${padded}.ts`,
        directory: "src/features",
        category: "direct_dependent" as const,
        depth: 1 as const,
        isRoute: false,
      };
    });

    const indirectNodes = Array.from({ length: 2 }, (_, index) => {
      const id = `src/pages/page-${index + 1}.tsx`;
      return {
        ...indirectTemplate,
        id,
        path: id,
        label: `page-${index + 1}.tsx`,
        directory: "src/pages",
        category: "indirect_dependent" as const,
        depth: 2 as const,
        isRoute: true,
      };
    });

    const synthetic: ImpactGraphData = {
      ...leaf,
      nodes: [originNode, ...directNodes, ...indirectNodes],
      edges: [],
    };

    const first = buildImpactGraphView(synthetic);
    const second = buildImpactGraphView(synthetic);
    assert.deepEqual(first, second);
    assert.equal(first.status, "ok");

    const tier0Nodes = first.nodes.filter((n) => n.tier === 0);
    const tier1Nodes = first.nodes.filter((n) => n.tier === 1);
    const tier2Nodes = first.nodes.filter((n) => n.tier === 2);

    assert.equal(tier0Nodes.length, 1);
    assert.equal(tier0Nodes[0].x, 0);

    const tier1ByX = new Map<number, typeof tier1Nodes>();
    for (const node of tier1Nodes) {
      const col = tier1ByX.get(node.x);
      if (col) {
        col.push(node);
      } else {
        tier1ByX.set(node.x, [node]);
      }
    }

    assert.equal(
      tier1ByX.size,
      Math.ceil(30 / MAX_ROWS_PER_SUBCOLUMN),
      "expected 30 nodes in tier 1 to wrap into 3 sub-columns",
    );
    for (const [, colNodes] of tier1ByX) {
      assert.ok(colNodes.length <= MAX_ROWS_PER_SUBCOLUMN);
    }

    const tier1Xs = [...tier1ByX.keys()].sort((a, b) => a - b);
    assert.equal(tier1Xs[1] - tier1Xs[0], SUBCOLUMN_SPACING_X);
    assert.equal(tier1Xs[2] - tier1Xs[1], SUBCOLUMN_SPACING_X);

    const tier1MaxX = tier1Xs[tier1Xs.length - 1];
    const tier2MinX = Math.min(...tier2Nodes.map((n) => n.x));
    assert.ok(
      tier2MinX >= tier1MaxX + NODE_WIDTH + TIER_GAP_X,
      "expected tier 2 to start after tier 1 width plus tier gap",
    );

    const positions = new Set(first.nodes.map((n) => `${n.x},${n.y}`));
    assert.equal(positions.size, first.nodes.length);
  });
});
