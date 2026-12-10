/**
 * Parallel analysis orchestration tests (PAR1).
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/lib/analysis/__tests__/orchestrator-parallel.test.ts
 */

import assert from "node:assert/strict";
import module from "node:module";
import { after, before, beforeEach, describe, it } from "node:test";

import { buildAnalysisContext } from "@/lib/analysis/build-context";
import { calibrateFindings } from "@/lib/analysis/confidence";
import {
  buildAffectedAreas,
  computeFinalDecision,
} from "@/lib/analysis/decision-engine";
import { computeRiskFromFindings } from "@/lib/analysis/risk";
import {
  buildAnalyzedPathSet,
  filterFindingsAffectedFiles,
} from "@/lib/analysis/validate-files";
import type { AiAnalysisProvider } from "@/lib/analysis/ai/types";
import type { ImpactAnalysisResult } from "@/lib/analysis/impact";
import type { IntentScopeResult } from "@/lib/analysis/scope/types";
import type {
  AiAnalysisResult,
  ChangedFileEvidence,
  DeterministicAnalysisResult,
  KbPredictedFailureMode,
} from "@/lib/analysis/types";
import type { RunAnalysisInput } from "@/lib/analysis/orchestrator";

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

type CollectedChangesResult = DeterministicAnalysisResult & {
  baseSha: string;
  headSha: string;
};

interface OrchestratorMockBridge {
  collectPullRequestChanges: (input: {
    owner: string;
    repo: string;
    pullNumber: number;
    installationId: number;
    headSha: string;
  }) => Promise<CollectedChangesResult>;
  analyzeIntentAndScope: (input: unknown) => Promise<IntentScopeResult>;
  createDefaultAiProvider: () => AiAnalysisProvider;
  analyzeImpact: (input: {
    owner: string;
    repo: string;
    installationId: number;
    headSha: string;
    changedFiles: ChangedFileEvidence[];
  }) => Promise<ImpactAnalysisResult>;
  predictFailureModesAdmin: (
    repositoryId: string,
    changedPaths: string[],
  ) => Promise<KbPredictedFailureMode[]>;
}

const MOCK_GLOBAL_KEY = "__verisOrchestratorParallelMocks" as const;
const mockHost = globalThis as unknown as Record<
  typeof MOCK_GLOBAL_KEY,
  OrchestratorMockBridge | undefined
>;

const MOCK_SPECIFIERS: Record<string, string> = {
  "@/lib/analysis/collect-changes":
    "mock://veris-orchestrator-parallel/collect-changes",
  "@/lib/analysis/scope": "mock://veris-orchestrator-parallel/scope",
  "@/lib/analysis/ai": "mock://veris-orchestrator-parallel/ai",
  "@/lib/analysis/impact": "mock://veris-orchestrator-parallel/impact",
  "@/services/knowledge-base":
    "mock://veris-orchestrator-parallel/knowledge-base",
};

const MOCK_SOURCES: Record<string, string> = {
  "mock://veris-orchestrator-parallel/collect-changes": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function collectPullRequestChanges(input) {
      return bridge().collectPullRequestChanges(input);
    }
  `,
  "mock://veris-orchestrator-parallel/scope": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function analyzeIntentAndScope(input) {
      return bridge().analyzeIntentAndScope(input);
    }
  `,
  "mock://veris-orchestrator-parallel/ai": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function createDefaultAiProvider() {
      return bridge().createDefaultAiProvider();
    }
  `,
  "mock://veris-orchestrator-parallel/impact": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function analyzeImpact(input) {
      return bridge().analyzeImpact(input);
    }
  `,
  "mock://veris-orchestrator-parallel/knowledge-base": `
    const bridge = () => globalThis.${MOCK_GLOBAL_KEY};
    export function predictFailureModesAdmin(repositoryId, changedPaths) {
      return bridge().predictFailureModesAdmin(repositoryId, changedPaths);
    }
  `,
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const BASE_SHA = "1111111111111111111111111111111111111111";
const HEAD_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function makeInput(overrides: Partial<RunAnalysisInput> = {}): RunAnalysisInput {
  return {
    analysisId: "analysis-par1",
    pullRequestId: "pr-par1",
    repositoryId: "repo-par1",
    owner: "acme",
    repo: "veris",
    pullNumber: 42,
    installationId: 9001,
    headSha: HEAD_SHA,
    repository: {
      fullName: "acme/veris",
      owner: "acme",
      name: "veris",
      defaultBranch: "main",
    },
    pullRequest: {
      number: 42,
      title: "feat: tighten auth token validation",
      description: "Validates JWT expiry on API routes.",
      authorLogin: "alice",
      sourceBranch: "feat/auth-validation",
      targetBranch: "main",
      htmlUrl: "https://github.com/acme/veris/pull/42",
    },
    ...overrides,
  };
}

function makeCollectedChanges(
  overrides: Partial<CollectedChangesResult> = {},
): CollectedChangesResult {
  const changedFiles: ChangedFileEvidence[] = [
    {
      path: "src/lib/auth/session.ts",
      previousPath: null,
      status: "modified",
      additions: 18,
      deletions: 4,
      category: "authentication",
      isBinary: false,
      excludedFromAi: false,
      excludeReason: null,
      patchExcerpt: "@@ -1,4 +1,18 @@\n+export function verifyToken() {}",
    },
    {
      path: "src/app/api/session/route.ts",
      previousPath: null,
      status: "modified",
      additions: 8,
      deletions: 2,
      category: "backend",
      isBinary: false,
      excludedFromAi: false,
      excludeReason: null,
      patchExcerpt: "@@ -1,2 +1,8 @@\n+verifyToken();",
    },
  ];
  return {
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    filesChanged: changedFiles.length,
    linesAdded: 26,
    linesDeleted: 6,
    categories: { authentication: 1, backend: 1 },
    sensitiveAreas: ["Authentication"],
    hasTests: false,
    changedFiles,
    ...overrides,
  };
}

function makeIntentScope(): IntentScopeResult {
  return {
    taskSummary: "Tighten auth token validation",
    taskSources: [
      {
        type: "pr_title",
        label: "PR title",
        excerpt: "feat: tighten auth token validation",
      },
    ],
    classification: "security",
    secondaryClassifications: ["feature"],
    scopeMatch: "matches",
    scopeMatchReason: "Implementation aligns with security intent.",
    coverage: "medium",
    coverageReason: "Expected auth and API areas are touched.",
    scopeCreepDetected: false,
    scopeCreepSummary: null,
    unrelatedFiles: [],
    expectedAreas: ["Authentication", "Backend"],
    actualAreas: ["Authentication", "Backend"],
    missingWork: [],
    overallRecommendation: "Proceed with security-focused review.",
    scopeScore: 88,
    scopeClassificationDb: "HIGH_COMPLIANCE",
  };
}

function makeAiResult(): AiAnalysisResult {
  return {
    summary: "Auth token expiry check changes require careful verification.",
    overallStatus: "review_recommended",
    provider: "openrouter",
    model: "test/model",
    findings: [
      {
        category: "AUTHENTICATION",
        severity: "medium",
        title: "Missing clock-skew leeway on token expiry",
        summary: "Strict comparison may reject valid tokens across nodes.",
        explanation:
          "verifyToken compares timestamps without leeway in src/lib/auth/session.ts.",
        evidence:
          "src/lib/auth/session.ts: verifyToken() enforces strict timestamp comparison.",
        affectedFiles: [
          "src/lib/auth/session.ts",
          "src/nonexistent/hallucinated.ts",
        ],
        confidence: 0.82,
        isInference: false,
      },
    ],
  };
}

function makeImpactResult(): ImpactAnalysisResult {
  return {
    impactClassification: "HIGH",
    confidence: 0.86,
    explanation:
      "This change is imported by 9 modules directly; potentially affects 4 route/page files.",
    totalDependencyCount: 12,
    directDependencyCount: 9,
    indirectDependencyCount: 3,
    affectedModules: ["Authentication", "Backend"],
    affectedRoutes: [
      "src/app/api/session/route.ts",
      "src/app/api/profile/route.ts",
      "src/app/api/repos/route.ts",
      "src/app/api/webhooks/route.ts",
    ],
    perFile: [
      {
        path: "src/lib/auth/session.ts",
        directDependents: ["src/app/api/session/route.ts"],
        indirectDependents: [],
        dependencyCount: 9,
        affectedRoutes: ["src/app/api/session/route.ts"],
      },
    ],
    affectedAreas: [
      {
        filePath: "src/lib/auth/session.ts",
        affectedArea: "Blast radius",
        impactType: "blast_radius_summary",
        confidence: 0.86,
        explanation:
          "This change is imported by 9 modules directly. Impact: HIGH (confidence 0.86).",
      },
      {
        filePath: "src/app/api/session/route.ts",
        affectedArea: "Route",
        impactType: "affected_route",
        confidence: 0.88,
        explanation:
          "Route/page module may be affected via imports from src/lib/auth/session.ts.",
      },
    ],
    graphMeta: {
      scannedFiles: 45,
      parsedFiles: 44,
      truncated: false,
      fetchErrors: 0,
    },
    impactGraph: {
      version: 1,
      nodes: [],
      edges: [],
      metadata: {
        maxDepth: 3,
        maxEdges: 1000,
        scannedFileCount: 45,
        treeFileCount: 45,
        changedFileCount: 2,
        changedSourceNodeCount: 2,
        unmappedChangedFiles: [],
        directDependentNodeCount: 9,
        indirectDependentNodeCount: 3,
        eligibleEdgeCount: 0,
        cycleGroupCount: 0,
        cyclesTruncated: false,
        cycleGroups: [],
        truncatedFileScan: false,
        fetchErrorCount: 0,
        edgesTruncated: false,
        omittedEdgesTotal: 0,
        provenanceTruncated: false,
      },
    },
  };
}

function makeKbMatches(): KbPredictedFailureMode[] {
  return [
    {
      patternId: "pat-1",
      pathGlob: "src/lib/auth/**",
      matchedPaths: ["src/lib/auth/session.ts"],
      findingCategory: "AUTHENTICATION",
      fileCategory: "authentication",
      riskArea: "Authentication",
      failureMode: "Token expiry skew rejection",
      typicalSeverity: "medium",
      occurrenceCount: 3,
      confirmedCount: 2,
      falsePositiveCount: 0,
      likelihoodScore: 0.78,
    },
  ];
}

describe("runPullRequestAnalysis parallel execution", () => {
  let hooks: RegisteredHooks | undefined;
  let runPullRequestAnalysis: typeof import("@/lib/analysis/orchestrator").runPullRequestAnalysis;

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

    const mod = await import("@/lib/analysis/orchestrator");
    runPullRequestAnalysis = mod.runPullRequestAnalysis;
  });

  after(() => {
    hooks?.deregister?.();
    delete mockHost[MOCK_GLOBAL_KEY];
  });

  beforeEach(() => {
    mockHost[MOCK_GLOBAL_KEY] = {
      collectPullRequestChanges: async () => makeCollectedChanges(),
      analyzeIntentAndScope: async () => makeIntentScope(),
      createDefaultAiProvider: () => ({
        name: "openrouter",
        isConfigured: () => true,
        analyzePullRequest: async () => makeAiResult(),
      }),
      analyzeImpact: async () => makeImpactResult(),
      predictFailureModesAdmin: async () => makeKbMatches(),
    };
  });

  it("starts analyzeImpact and KB lookup before scope and AI resolve, and logs stage durationMs", async () => {
    const scopeDeferred = createDeferred<IntentScopeResult>();
    const aiDeferred = createDeferred<AiAnalysisResult>();
    const impactDeferred = createDeferred<ImpactAnalysisResult>();
    const kbDeferred = createDeferred<KbPredictedFailureMode[]>();

    const events: string[] = [];
    let impactStartedBeforeScopeResolved = false;
    let impactStartedBeforeAiResolved = false;
    let kbStartedBeforeAiResolved = false;
    let aiResolved = false;
    let scopeResolved = false;

    const capturedLogs: Array<Record<string, unknown>> = [];
    const origInfo = console.info;
    console.info = (...args: unknown[]) => {
      if (typeof args[0] === "string") {
        try {
          capturedLogs.push(JSON.parse(args[0]) as Record<string, unknown>);
        } catch {
          // ignore non-JSON logs
        }
      }
    };

    try {
      mockHost[MOCK_GLOBAL_KEY] = {
        collectPullRequestChanges: async () => {
          events.push("collect_called");
          return makeCollectedChanges();
        },
        analyzeIntentAndScope: () => {
          events.push("scope_called");
          return scopeDeferred.promise.then((res) => {
            scopeResolved = true;
            events.push("scope_resolved");
            return res;
          });
        },
        createDefaultAiProvider: () => ({
          name: "openrouter",
          isConfigured: () => true,
          analyzePullRequest: () => {
            events.push("ai_called");
            return aiDeferred.promise.then((res) => {
              aiResolved = true;
              events.push("ai_resolved");
              return res;
            });
          },
        }),
        analyzeImpact: () => {
          events.push("impact_called");
          impactStartedBeforeScopeResolved = !scopeResolved;
          impactStartedBeforeAiResolved = !aiResolved;
          return impactDeferred.promise;
        },
        predictFailureModesAdmin: () => {
          events.push("kb_called");
          kbStartedBeforeAiResolved = !aiResolved;
          return kbDeferred.promise;
        },
      };

      const runPromise = runPullRequestAnalysis(makeInput());

      // Wait until scope, impact, and KB are all in flight
      await flushEventLoop();

      assert.equal(events.includes("impact_called"), true);
      assert.equal(events.includes("kb_called"), true);
      assert.equal(events.includes("scope_called"), true);
      assert.equal(events.includes("ai_called"), false);
      assert.equal(impactStartedBeforeScopeResolved, true);
      assert.equal(impactStartedBeforeAiResolved, true);
      assert.equal(kbStartedBeforeAiResolved, true);

      // Resolve scope so AI request starts while impact is still pending
      scopeDeferred.resolve(makeIntentScope());
      await flushEventLoop();

      assert.equal(events.includes("ai_called"), true);
      assert.equal(aiResolved, false);

      // Resolve impact and KB before AI finishes, then resolve AI
      impactDeferred.resolve(makeImpactResult());
      kbDeferred.resolve(makeKbMatches());
      await flushEventLoop();

      aiDeferred.resolve(makeAiResult());
      const output = await runPromise;

      assert.equal(output.impact.impactClassification, "HIGH");
      assert.deepEqual(output.knowledgeBase?.matches, makeKbMatches());

      const scopeLog = capturedLogs.find(
        (entry) => entry.event === "scope_analysis_completed",
      );
      const impactLog = capturedLogs.find(
        (entry) => entry.event === "impact_analysis_completed",
      );
      assert.ok(scopeLog, "expected scope_analysis_completed log");
      assert.ok(impactLog, "expected impact_analysis_completed log");
      assert.equal(typeof scopeLog.durationMs, "number");
      assert.ok((scopeLog.durationMs as number) >= 0);
      assert.equal(typeof impactLog.durationMs, "number");
      assert.ok((impactLog.durationMs as number) >= 0);
    } finally {
      console.info = origInfo;
    }
  });

  it("returns identical impact and finalDecision as sequential evaluation on the same fixture", async () => {
    const input = makeInput();
    const collected = makeCollectedChanges();
    const intentScope = makeIntentScope();
    const aiRaw = makeAiResult();
    const impactFixture = makeImpactResult();
    const kbFixture = makeKbMatches();

    mockHost[MOCK_GLOBAL_KEY] = {
      collectPullRequestChanges: async () => collected,
      analyzeIntentAndScope: async () => intentScope,
      createDefaultAiProvider: () => ({
        name: "openrouter",
        isConfigured: () => true,
        analyzePullRequest: async () => aiRaw,
      }),
      analyzeImpact: async () => impactFixture,
      predictFailureModesAdmin: async () => kbFixture,
    };

    const output = await runPullRequestAnalysis(input);

    // Independently compute expected sequential outputs using the real modules
    const { baseSha, headSha: pinnedHead, ...deterministicBase } = collected;
    const expectedDeterministic: DeterministicAnalysisResult = {
      ...deterministicBase,
      intentScope,
    };
    const expectedContext = buildAnalysisContext({
      repository: input.repository,
      pullRequest: input.pullRequest,
      headSha: pinnedHead,
      deterministic: expectedDeterministic,
    });
    const analyzedPaths = buildAnalyzedPathSet(expectedDeterministic.changedFiles);
    const filteredFindings = filterFindingsAffectedFiles(
      aiRaw.findings,
      analyzedPaths,
    );
    const calibratedFindings = calibrateFindings(
      filteredFindings,
      expectedContext,
      analyzedPaths,
    );
    const expectedRisk = computeRiskFromFindings(
      calibratedFindings,
      expectedDeterministic,
    );
    const expectedAffectedAreas =
      impactFixture.affectedAreas.length > 0
        ? impactFixture.affectedAreas
        : buildAffectedAreas({
            deterministic: expectedDeterministic,
            intentScope,
          });
    const expectedFinalDecision = computeFinalDecision({
      riskScore: expectedRisk.riskScore,
      riskClassification: expectedRisk.riskClassification,
      scopeScore: intentScope.scopeScore,
      scopeClassification: intentScope.scopeClassificationDb,
      impactClassification: impactFixture.impactClassification,
      impactConfidence: impactFixture.confidence,
      impactExplanation: impactFixture.explanation,
      riskFactors: expectedRisk.factors,
      affectedAreas: expectedAffectedAreas,
      scopeCreepDetected: intentScope.scopeCreepDetected,
      unrelatedFiles: intentScope.unrelatedFiles,
      coverage: intentScope.coverage,
      sensitiveAreas: expectedDeterministic.sensitiveAreas,
    });

    assert.equal(output.baseSha, baseSha);
    assert.equal(output.headSha, pinnedHead);
    assert.deepEqual(output.impact, impactFixture);
    assert.deepEqual(output.risk, expectedRisk);
    assert.deepEqual(output.finalDecision, expectedFinalDecision);
    assert.deepEqual(output.affectedAreas, expectedAffectedAreas);
    assert.deepEqual(output.ai.findings, calibratedFindings);
    // Verify real validate-files dropped hallucinated path and real impact escalated LOW -> REVIEW_RECOMMENDED
    assert.deepEqual(output.ai.findings[0].affectedFiles, [
      "src/lib/auth/session.ts",
    ]);
    assert.equal(output.finalDecision.riskClassification, "LOW");
    assert.equal(output.finalDecision.impactClassification, "HIGH");
    assert.equal(output.finalDecision.finalDecision, "REVIEW_RECOMMENDED");
    assert.equal(output.ai.overallStatus, "review_recommended");
    assert.deepEqual(output.knowledgeBase, { matches: kbFixture });
  });

  it("rejects with AI error and emits no unhandledRejection even when impact also rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const impactDeferred = createDeferred<ImpactAnalysisResult>();
      const aiError = new Error("OpenRouter 503 upstream failure");

      mockHost[MOCK_GLOBAL_KEY] = {
        collectPullRequestChanges: async () => makeCollectedChanges(),
        analyzeIntentAndScope: async () => makeIntentScope(),
        createDefaultAiProvider: () => ({
          name: "openrouter",
          isConfigured: () => true,
          analyzePullRequest: async () => {
            throw aiError;
          },
        }),
        analyzeImpact: () => impactDeferred.promise,
        predictFailureModesAdmin: async () => {
          throw new Error("KB lookup transient error");
        },
      };

      const origError = console.error;
      console.error = () => {};
      try {
        await assert.rejects(
          () => runPullRequestAnalysis(makeInput()),
          (err: unknown) => {
            assert.strictEqual(err, aiError);
            return true;
          },
        );

        // Reject impact AFTER runPullRequestAnalysis has already rejected with the AI error
        impactDeferred.reject(new Error("GitHub tree fetch failed"));
        await flushEventLoop();
        await new Promise((resolve) => setTimeout(resolve, 10));
      } finally {
        console.error = origError;
      }

      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects with the analyzeImpact error when analyzeImpact rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const impactError = new Error("Impact graph computation failed");
      const aiDeferred = createDeferred<AiAnalysisResult>();

      mockHost[MOCK_GLOBAL_KEY] = {
        collectPullRequestChanges: async () => makeCollectedChanges(),
        analyzeIntentAndScope: async () => makeIntentScope(),
        createDefaultAiProvider: () => ({
          name: "openrouter",
          isConfigured: () => true,
          analyzePullRequest: () => aiDeferred.promise,
        }),
        // Reject early while AI is still running
        analyzeImpact: async () => {
          throw impactError;
        },
        predictFailureModesAdmin: async () => [],
      };

      const runPromise = runPullRequestAnalysis(makeInput());
      await flushEventLoop();
      // Let AI resolve after impact already rejected
      aiDeferred.resolve(makeAiResult());

      await assert.rejects(
        () => runPromise,
        (err: unknown) => {
          assert.strictEqual(err, impactError);
          return true;
        },
      );

      await flushEventLoop();
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects on SHA integrity mismatch before analyzeImpact or KB lookup is called", async () => {
    let impactCalls = 0;
    let kbCalls = 0;
    let scopeCalls = 0;

    mockHost[MOCK_GLOBAL_KEY] = {
      collectPullRequestChanges: async () =>
        makeCollectedChanges({
          headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        }),
      analyzeIntentAndScope: async () => {
        scopeCalls += 1;
        return makeIntentScope();
      },
      createDefaultAiProvider: () => ({
        name: "openrouter",
        isConfigured: () => true,
        analyzePullRequest: async () => makeAiResult(),
      }),
      analyzeImpact: async () => {
        impactCalls += 1;
        return makeImpactResult();
      },
      predictFailureModesAdmin: async () => {
        kbCalls += 1;
        return [];
      },
    };

    await assert.rejects(
      () => runPullRequestAnalysis(makeInput()),
      /SHA integrity violation/,
    );

    assert.equal(impactCalls, 0);
    assert.equal(kbCalls, 0);
    assert.equal(scopeCalls, 0);
  });
});
