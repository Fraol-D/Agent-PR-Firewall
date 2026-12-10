/**
 * Unit tests for Impact Graph historical failure predictions (`graph-predictions.ts`)
 * and client-safe glob extraction (`knowledge-base/glob.ts`).
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/lib/analysis/impact/__tests__/graph-predictions.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  computeGraphPredictions,
  MAX_PREDICTED_GRAPH_NODES,
  predictionSummary,
} from "@/lib/analysis/impact/graph-predictions";
import type {
  ImpactGraphData,
  ImpactGraphNode,
} from "@/lib/analysis/impact/impact-graph";
import { globToRegExp as barrelGlobToRegExp } from "@/lib/analysis/knowledge-base";
import { globToRegExp as directGlobToRegExp } from "@/lib/analysis/knowledge-base/glob";
import { globToRegExp as patternsGlobToRegExp } from "@/lib/analysis/knowledge-base/patterns";
import type { KbPredictedFailureMode } from "@/lib/analysis/types";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(THIS_DIR, "fixtures");
const KB_DIR = path.resolve(THIS_DIR, "../../knowledge-base");

function loadFixture(filename: string): ImpactGraphData {
  const raw = readFileSync(path.join(FIXTURES_DIR, filename), "utf8");
  return JSON.parse(raw) as ImpactGraphData;
}

function makeMatch(
  overrides: Partial<KbPredictedFailureMode> & {
    patternId: string;
    pathGlob: string;
  },
): KbPredictedFailureMode {
  return {
    matchedPaths: [],
    findingCategory: "RELIABILITY",
    fileCategory: "frontend",
    riskArea: null,
    failureMode: "Historical regression in this module",
    typicalSeverity: "medium",
    occurrenceCount: 2,
    confirmedCount: 2,
    falsePositiveCount: 0,
    likelihoodScore: 0.75,
    ...overrides,
  };
}

function cloneNode(
  template: ImpactGraphNode,
  overrides: Partial<ImpactGraphNode> & { path: string },
): ImpactGraphNode {
  const label = overrides.path.split("/").pop() ?? overrides.path;
  const lastSlash = overrides.path.lastIndexOf("/");
  const directory = lastSlash >= 0 ? overrides.path.slice(0, lastSlash) : "";
  return {
    ...template,
    id: overrides.path,
    label,
    directory,
    ...overrides,
  };
}

describe("computeGraphPredictions", () => {
  test("returns empty object for null graph or empty matches", () => {
    const leaf = loadFixture("veris-leaf-pr.impact-graph.json");
    const sampleMatch = makeMatch({
      patternId: "pat-1",
      pathGlob: "src/**",
    });

    assert.deepEqual(computeGraphPredictions(null, [sampleMatch]), {});
    assert.deepEqual(computeGraphPredictions(leaf, []), {});
    assert.deepEqual(
      computeGraphPredictions({ ...leaf, nodes: [], edges: [] }, [sampleMatch]),
      {},
    );
  });

  test("matches changed files and records isChanged = true", () => {
    const leaf = loadFixture("veris-leaf-pr.impact-graph.json");
    const match = makeMatch({
      patternId: "pat-brand",
      pathGlob: "src/components/brand/**",
      failureMode: "SVG hydration mismatch in brand logo",
      occurrenceCount: 3,
      likelihoodScore: 0.8,
      matchedPaths: ["src/components/brand/logo.tsx"],
    });

    const predictions = computeGraphPredictions(leaf, [match]);

    assert.deepEqual(Object.keys(predictions), [
      "src/components/brand/logo.tsx",
    ]);
    assert.deepEqual(predictions["src/components/brand/logo.tsx"], {
      path: "src/components/brand/logo.tsx",
      patterns: [
        {
          patternId: "pat-brand",
          pathGlob: "src/components/brand/**",
          failureMode: "SVG hydration mismatch in brand logo",
          occurrenceCount: 3,
          likelihoodScore: 0.8,
        },
      ],
      maxLikelihood: 0.8,
      isChanged: true,
    });
    assert.deepEqual(predictionSummary(predictions), {
      total: 1,
      changed: 1,
      dependents: 0,
    });
  });

  test("matches direct and indirect dependent nodes even when not in matchedPaths", () => {
    const leaf = loadFixture("veris-leaf-pr.impact-graph.json");
    const match = makeMatch({
      patternId: "pat-app",
      pathGlob: "src/app/**",
      failureMode: "Broken SSR route layout",
      occurrenceCount: 4,
      likelihoodScore: 0.714,
      matchedPaths: [],
    });

    const predictions = computeGraphPredictions(leaf, [match]);
    const predictedPaths = Object.keys(predictions).sort();

    assert.deepEqual(predictedPaths, [
      "src/app/dashboard/layout.tsx",
      "src/app/login/page.tsx",
      "src/app/page.tsx",
    ]);
    for (const p of predictedPaths) {
      assert.equal(predictions[p].isChanged, false);
      assert.equal(predictions[p].maxLikelihood, 0.714);
    }
    assert.deepEqual(predictionSummary(predictions), {
      total: 3,
      changed: 0,
      dependents: 3,
    });
  });

  test("aggregates multiple patterns on one node and computes maxLikelihood", () => {
    const leaf = loadFixture("veris-leaf-pr.impact-graph.json");
    const matches: KbPredictedFailureMode[] = [
      makeMatch({
        patternId: "pat-broad",
        pathGlob: "src/components/**",
        failureMode: "Stale prop interface",
        occurrenceCount: 1,
        likelihoodScore: 0.5,
      }),
      makeMatch({
        patternId: "pat-layout",
        pathGlob: "src/components/layout/**",
        failureMode: "Navigation overflow regression",
        occurrenceCount: 5,
        likelihoodScore: 0.857,
      }),
    ];

    const predictions = computeGraphPredictions(leaf, matches);
    const header = predictions["src/components/layout/dashboard-header.tsx"];
    assert.ok(header, "expected layout dependent to be predicted");
    assert.equal(header.isChanged, false);
    assert.equal(header.maxLikelihood, 0.857);
    assert.deepEqual(
      header.patterns.map((p) => p.patternId),
      ["pat-layout", "pat-broad"],
    );

    const logo = predictions["src/components/brand/logo.tsx"];
    assert.ok(logo, "expected changed brand node to be predicted");
    assert.equal(logo.isChanged, true);
    assert.equal(logo.maxLikelihood, 0.5);
    assert.deepEqual(
      logo.patterns.map((p) => p.patternId),
      ["pat-broad"],
    );

    assert.deepEqual(predictionSummary(predictions), {
      total: 4,
      changed: 1,
      dependents: 3,
    });
  });

  test("honours glob semantics for 'src/**', '**/x.sql', and '*.ts'", () => {
    const leaf = loadFixture("veris-leaf-pr.impact-graph.json");
    const tpl = leaf.nodes[1];

    const synthetic: ImpactGraphData = {
      ...leaf,
      nodes: [
        cloneNode(tpl, { path: "root.ts", category: "changed", depth: 0 }),
        cloneNode(tpl, { path: "src/index.ts", category: "direct_dependent", depth: 1 }),
        cloneNode(tpl, { path: "src/nested/deep.tsx", category: "indirect_dependent", depth: 2 }),
        cloneNode(tpl, { path: "other/src/file.ts", category: "direct_dependent", depth: 1 }),
        cloneNode(tpl, { path: "x.sql", category: "direct_dependent", depth: 1 }),
        cloneNode(tpl, { path: "supabase/migrations/x.sql", category: "indirect_dependent", depth: 2 }),
        cloneNode(tpl, { path: "supabase/migrations/yx.sql", category: "indirect_dependent", depth: 2 }),
      ],
      edges: [],
    };

    const srcPreds = computeGraphPredictions(synthetic, [
      makeMatch({ patternId: "p-src", pathGlob: "src/**" }),
    ]);
    assert.deepEqual(Object.keys(srcPreds).sort(), [
      "src/index.ts",
      "src/nested/deep.tsx",
    ]);

    const sqlPreds = computeGraphPredictions(synthetic, [
      makeMatch({ patternId: "p-sql", pathGlob: "**/x.sql" }),
    ]);
    assert.deepEqual(Object.keys(sqlPreds).sort(), [
      "supabase/migrations/x.sql",
      "x.sql",
    ]);

    const rootTsPreds = computeGraphPredictions(synthetic, [
      makeMatch({ patternId: "p-ts", pathGlob: "*.ts" }),
    ]);
    assert.deepEqual(Object.keys(rootTsPreds).sort(), ["root.ts"]);
  });

  test("caps predicted nodes at 200 deterministically by maxLikelihood desc then path asc", () => {
    const wide = loadFixture("veris-types-wide-pr.impact-graph.json");
    const tpl = wide.nodes[1];

    // 10 high-likelihood nodes + 240 tie-likelihood nodes = 250 total matching nodes
    const highNodes = Array.from({ length: 10 }, (_, idx) =>
      cloneNode(tpl, {
        path: `src/high/file-${String(idx).padStart(3, "0")}.ts`,
        category: idx === 0 ? "changed" : "direct_dependent",
        depth: idx === 0 ? 0 : 1,
      }),
    );
    const mediumNodes = Array.from({ length: 240 }, (_, idx) =>
      cloneNode(tpl, {
        path: `src/med/file-${String(idx).padStart(3, "0")}.ts`,
        category: "indirect_dependent",
        depth: 2,
      }),
    );

    const allNodes = [...mediumNodes, ...highNodes];
    const matches: KbPredictedFailureMode[] = [
      makeMatch({
        patternId: "pat-high",
        pathGlob: "src/high/**",
        likelihoodScore: 0.9,
      }),
      makeMatch({
        patternId: "pat-med",
        pathGlob: "src/med/**",
        likelihoodScore: 0.6,
      }),
    ];

    const forward = computeGraphPredictions(
      { ...wide, nodes: allNodes, edges: [] },
      matches,
    );
    const reversed = computeGraphPredictions(
      { ...wide, nodes: [...allNodes].reverse(), edges: [] },
      [...matches].reverse(),
    );

    assert.equal(Object.keys(forward).length, MAX_PREDICTED_GRAPH_NODES);
    assert.equal(MAX_PREDICTED_GRAPH_NODES, 200);
    assert.deepEqual(forward, reversed);
    assert.deepEqual(Object.keys(forward), Object.keys(reversed));

    // All 10 high-likelihood nodes must be retained first
    const keys = Object.keys(forward);
    for (let i = 0; i < 10; i += 1) {
      assert.equal(keys[i], `src/high/file-${String(i).padStart(3, "0")}.ts`);
      assert.equal(forward[keys[i]].maxLikelihood, 0.9);
    }

    // Remaining 190 slots must be the lexicographically first medium nodes (000..189)
    assert.equal(keys[10], "src/med/file-000.ts");
    assert.equal(keys[199], "src/med/file-189.ts");
    assert.equal(forward["src/med/file-190.ts"], undefined);

    assert.deepEqual(predictionSummary(forward), {
      total: 200,
      changed: 1,
      dependents: 199,
    });
  });

  test("predictionSummary returns zero counts for empty predictions", () => {
    assert.deepEqual(predictionSummary({}), {
      total: 0,
      changed: 0,
      dependents: 0,
    });
  });

  test("works against realistic tenant-isolation fixture with mixed changed and dependent hits", () => {
    const tenant = loadFixture("veris-tenant-isolation-pr.impact-graph.json");
    const matches: KbPredictedFailureMode[] = [
      makeMatch({
        patternId: "pat-services",
        pathGlob: "src/services/**",
        failureMode: "Missing workspace tenant filter",
        occurrenceCount: 3,
        likelihoodScore: 0.8,
      }),
      makeMatch({
        patternId: "pat-api",
        pathGlob: "src/app/api/**",
        failureMode: "Unscoped repository query in route handler",
        occurrenceCount: 2,
        likelihoodScore: 0.75,
      }),
    ];

    const predictions = computeGraphPredictions(tenant, matches);
    const summary = predictionSummary(predictions);

    assert.ok(summary.total > 0, "expected matches in tenant-isolation fixture");
    assert.equal(summary.total, summary.changed + summary.dependents);
    assert.ok(summary.dependents > 0, "expected dependent matches");
  });
});

describe("knowledge-base glob module client-bundle safety", () => {
  test("glob.ts contains no node: imports", () => {
    const globSource = readFileSync(path.join(KB_DIR, "glob.ts"), "utf8");
    assert.equal(
      globSource.includes("node:"),
      false,
      "glob.ts must not import any node: built-in modules",
    );
  });

  test("patterns.ts and barrel index still export globToRegExp with identical behaviour", () => {
    assert.equal(patternsGlobToRegExp, directGlobToRegExp);
    assert.equal(barrelGlobToRegExp, directGlobToRegExp);

    const cases: Array<[string, string, boolean]> = [
      ["src/**", "src/a/b.ts", true],
      ["src/**", "other/src/a.ts", false],
      ["**/x.sql", "x.sql", true],
      ["**/x.sql", "db/migrations/x.sql", true],
      ["**/x.sql", "db/yx.sql", false],
      ["*.ts", "index.ts", true],
      ["*.ts", "src/index.ts", false],
      ["a.b", "a.b", true],
      ["a.b", "axb", false],
      ["src/?.ts", "src/a.ts", true],
      ["src/?.ts", "src/ab.ts", false],
    ];

    for (const [glob, target, expected] of cases) {
      assert.equal(directGlobToRegExp(glob).test(target), expected);
      assert.equal(patternsGlobToRegExp(glob).test(target), expected);
      assert.equal(barrelGlobToRegExp(glob).test(target), expected);
    }
  });
});
