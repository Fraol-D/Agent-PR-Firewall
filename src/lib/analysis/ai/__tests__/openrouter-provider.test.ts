/**
 * Unit tests for OpenRouter provider reliability, structured 429 classification,
 * sanitized diagnostics, SDK retry configuration, and Gemma JSON-mode payloads.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/lib/analysis/ai/__tests__/openrouter-provider.test.ts
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import type OpenAI from "openai";

import { AiProviderError } from "@/lib/analysis/ai/errors";
import {
  buildOpenRouterResponseFormat,
  JSON_OBJECT_ONLY_MODELS,
  OPENROUTER_REQUEST_TIMEOUT_MS,
  OPENROUTER_TOTAL_DEADLINE_MS,
  OpenRouterAnalysisProvider,
  OpenRouterProviderError,
  sanitizeOpenRouterDiagnosticText,
  STRUCTURED_OUTPUT_MODELS,
} from "@/lib/analysis/ai/openrouter-provider";
import type { AnalysisContext } from "@/lib/analysis/types";

const FIXED_NOW_MS = 1_765_000_000_000;
const TEST_API_KEY = "sk-or-v1-testkey998877665544332211secret";
const TEST_MODEL = "meta/muse-ember-1.1:free";
const FULL_HEAD_SHA = "deadbeef1234567890abcdef1234567890abcdef";

function buildSampleContext(): AnalysisContext {
  return {
    repository: {
      fullName: "acme/veris-demo",
      owner: "acme",
      name: "veris-demo",
      defaultBranch: "main",
    },
    pullRequest: {
      number: 42,
      title: "Tighten token validation",
      description: "Validate session expiry before refresh.",
      authorLogin: "alice",
      sourceBranch: "fix/session-expiry",
      targetBranch: "main",
      htmlUrl: "https://github.com/acme/veris-demo/pull/42",
    },
    commit: {
      headSha: FULL_HEAD_SHA,
    },
    stats: {
      filesChanged: 1,
      linesAdded: 10,
      linesDeleted: 2,
      filesIncludedInAi: 1,
      filesExcludedFromAi: 0,
      truncatedPatches: false,
    },
    changedFiles: [
      {
        path: "src/auth/session.ts",
        previousPath: null,
        status: "modified",
        additions: 10,
        deletions: 2,
        category: "authentication",
        isBinary: false,
        excludedFromAi: false,
        patchExcerpt: "@@ -1,3 +1,5 @@\n+if (expired) throw new Error('expired');",
      },
    ],
    aiContextText: "PRIVATE_DIFF_MARKER_DO_NOT_LOG_IN_DIAGNOSTICS",
    sensitiveAreas: ["authentication"],
  };
}

interface CapturedRequest {
  url: string;
  method: string;
  headers: Headers;
  bodyJson: Record<string, unknown>;
}

function createMockFetch(
  responder: (
    callIndex: number,
    captured: CapturedRequest,
  ) => Response | Promise<Response>,
) {
  const calls: CapturedRequest[] = [];

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const bodyJson = JSON.parse(rawBody) as Record<string, unknown>;
    const captured: CapturedRequest = { url, method, headers, bodyJson };
    calls.push(captured);
    return responder(calls.length - 1, captured);
  };

  return { mockFetch, calls };
}

function jsonResponse(
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}

function captureErrorLogs<T>(fn: () => Promise<T>): Promise<{
  result?: T;
  thrown?: unknown;
  lines: string[];
  parsedEvents: Array<Record<string, unknown>>;
}> {
  const originalConsoleError = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  };

  return fn()
    .then(
      (result) => ({ result, lines }),
      (thrown: unknown) => ({ thrown, lines }),
    )
    .then((outcome) => {
      const parsedEvents: Array<Record<string, unknown>> = [];
      for (const line of outcome.lines) {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedEvents.push(parsed as Record<string, unknown>);
          }
        } catch {
          /* non-JSON console output */
        }
      }
      return { ...outcome, parsedEvents };
    })
    .finally(() => {
      console.error = originalConsoleError;
    });
}

describe("OpenRouterAnalysisProvider", () => {
  const savedApiKey = process.env.OPENROUTER_API_KEY;
  const savedModel = process.env.OPENROUTER_MODEL;
  const savedFallbackModels = process.env.OPENROUTER_FALLBACK_MODELS;

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = TEST_API_KEY;
    process.env.OPENROUTER_MODEL = TEST_MODEL;
    delete process.env.OPENROUTER_FALLBACK_MODELS;
  });

  afterEach(() => {
    if (savedApiKey === undefined) {
      delete process.env.OPENROUTER_API_KEY;
    } else {
      process.env.OPENROUTER_API_KEY = savedApiKey;
    }
    if (savedModel === undefined) {
      delete process.env.OPENROUTER_MODEL;
    } else {
      process.env.OPENROUTER_MODEL = savedModel;
    }
    if (savedFallbackModels === undefined) {
      delete process.env.OPENROUTER_FALLBACK_MODELS;
    } else {
      process.env.OPENROUTER_FALLBACK_MODELS = savedFallbackModels;
    }
  });

  test("disables OpenAI SDK automatic retries (maxRetries === 0) and sets 90s timeout", async () => {
    let createdClient: OpenAI | null = null;
    const { mockFetch, calls } = createMockFetch(() =>
      jsonResponse(
        500,
        { error: { code: 500, message: "Internal gateway error" } },
        { "x-request-id": "req_500_noretry" },
      ),
    );

    const sleepCalls: number[] = [];
    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => FIXED_NOW_MS,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      onClientCreated: (client) => {
        createdClient = client;
      },
    });

    const { thrown } = await captureErrorLogs(() =>
      provider.analyzePullRequest(buildSampleContext()),
    );

    assert.ok(createdClient, "Expected OpenAI client to be instantiated");
    assert.equal((createdClient as OpenAI).maxRetries, 0);
    assert.equal(
      (createdClient as OpenAI).timeout,
      OPENROUTER_REQUEST_TIMEOUT_MS,
    );
    assert.equal(
      calls.length,
      3,
      "Expected 1 initial attempt + 2 app-level retries on upstream_5xx",
    );
    assert.equal(sleepCalls.length, 2);
    assert.ok(thrown instanceof AiProviderError);
    assert.ok(thrown instanceof OpenRouterProviderError);
    assert.equal(thrown.httpStatus, 500);
    assert.equal(thrown.category, "upstream_5xx");
    assert.equal(thrown.retryable, true);
    assert.equal(thrown.model, TEST_MODEL);
    assert.equal(thrown.errorCategory, "upstream_error");
  });

  test("classifies OpenRouter gateway 429 rate limits using headers and metadata", async () => {
    process.env.OPENROUTER_MODEL = "google/gemma-4-31b-it:free";
    const resetMs = String(FIXED_NOW_MS + 25_000);

    const { mockFetch, calls } = createMockFetch(() =>
      jsonResponse(
        429,
        {
          error: {
            code: 429,
            message: "Rate limit exceeded: free-models-per-min.",
            metadata: {
              headers: {
                "X-RateLimit-Limit": "20",
                "X-RateLimit-Remaining": "0",
                "X-RateLimit-Reset": resetMs,
              },
            },
          },
        },
        {
          "x-request-id": "req_gateway_429",
          "retry-after": "25",
        },
      ),
    );

    const sleepCalls: number[] = [];
    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => FIXED_NOW_MS,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const { thrown, parsedEvents } = await captureErrorLogs(() =>
      provider.analyzePullRequest(buildSampleContext()),
    );

    assert.equal(calls.length, 1, "Retry-After > 5s bound must fail fast");
    assert.deepEqual(sleepCalls, []);
    assert.ok(thrown instanceof OpenRouterProviderError);
    assert.equal(thrown.httpStatus, 429);
    assert.equal(thrown.errorCategory, "rate_limit");
    assert.equal(thrown.limitSource, "gateway_rate_limit");
    assert.match(thrown.message, /gateway limit/i);
    assert.match(thrown.message, /~25s/);

    const failedLog = parsedEvents.find((e) => e.event === "ai_request_failed");
    assert.ok(failedLog, "Expected ai_request_failed structured log");
    assert.equal(failedLog.httpStatus, 429);
    assert.equal(failedLog.requestId, "req_gateway_429");
    assert.equal(failedLog.providerErrorCode, "429");
    assert.equal(failedLog.upstreamProvider, null);
    assert.equal(failedLog.retryAfter, "25");
    assert.equal(failedLog.rateLimitLimit, "20");
    assert.equal(failedLog.rateLimitRemaining, "0");
    assert.equal(failedLog.rateLimitReset, resetMs);
    assert.equal(failedLog.limitSource, "gateway_rate_limit");
    assert.equal(failedLog.errorCategory, "rate_limit");
  });

  test("classifies upstream provider 429 congestion separately from gateway limits", async () => {
    process.env.OPENROUTER_MODEL = "google/gemma-4-31b-it:free";

    const { mockFetch, calls } = createMockFetch(() =>
      jsonResponse(
        429,
        {
          error: {
            code: 429,
            // Deliberately omits 'rate limit' text and includes 'authentication'
            // to prove classification uses structured status + metadata first.
            message:
              "Provider returned error during upstream authentication pool check",
            metadata: {
              provider_name: "Google AI Studio",
              raw: JSON.stringify({
                error: {
                  code: 429,
                  message: "Resource has been exhausted (e.g. check quota).",
                  status: "RESOURCE_EXHAUSTED",
                },
              }),
            },
          },
        },
        {
          "x-request-id": "req_upstream_429",
        },
      ),
    );

    const sleepCalls: number[] = [];
    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => FIXED_NOW_MS,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const { thrown, parsedEvents } = await captureErrorLogs(() =>
      provider.analyzePullRequest(buildSampleContext()),
    );

    assert.equal(
      calls.length,
      1,
      "Must not perform arbitrary automatic retries without bounded Retry-After",
    );
    assert.deepEqual(sleepCalls, []);
    assert.ok(thrown instanceof OpenRouterProviderError);
    assert.equal(thrown.httpStatus, 429);
    assert.equal(thrown.errorCategory, "rate_limit");
    assert.equal(thrown.limitSource, "upstream_provider");
    assert.match(thrown.message, /upstream provider is rate-limited/i);

    const failedLog = parsedEvents.find((e) => e.event === "ai_request_failed");
    assert.ok(failedLog);
    assert.equal(failedLog.httpStatus, 429);
    assert.equal(failedLog.requestId, "req_upstream_429");
    assert.equal(failedLog.upstreamProvider, "Google AI Studio");
    assert.equal(failedLog.providerErrorCode, "RESOURCE_EXHAUSTED");
    assert.equal(failedLog.limitSource, "upstream_provider");
    assert.equal(failedLog.errorCategory, "rate_limit");
  });

  test("fails fast on daily quota exhaustion without retrying even if Retry-After is short", async () => {
    process.env.OPENROUTER_MODEL = "google/gemma-4-31b-it:free";
    const sixHoursLaterMs = String(FIXED_NOW_MS + 6 * 60 * 60 * 1000);

    // Sub-case A: explicit free-models-per-day message + short Retry-After header
    const { mockFetch: fetchA, calls: callsA } = createMockFetch(() =>
      jsonResponse(
        429,
        {
          error: {
            code: 429,
            message:
              "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day.",
          },
        },
        {
          "x-request-id": "req_daily_msg",
          "retry-after": "2",
          "x-ratelimit-limit": "50",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": sixHoursLaterMs,
        },
      ),
    );

    const sleepCallsA: number[] = [];
    const providerA = new OpenRouterAnalysisProvider({
      fetch: fetchA,
      now: () => FIXED_NOW_MS,
      sleep: async (ms) => {
        sleepCallsA.push(ms);
      },
    });

    const outcomeA = await captureErrorLogs(() =>
      providerA.analyzePullRequest(buildSampleContext()),
    );

    assert.equal(callsA.length, 1, "Daily quota exhaustion must fail fast");
    assert.deepEqual(sleepCallsA, [], "Daily quota exhaustion must never sleep");
    assert.ok(outcomeA.thrown instanceof OpenRouterProviderError);
    assert.equal(outcomeA.thrown.errorCategory, "daily_quota");
    assert.equal(outcomeA.thrown.limitSource, "daily_quota");
    assert.match(outcomeA.thrown.message, /daily free-tier quota exceeded/i);

    // Sub-case B: generic message, inferred via X-RateLimit-Remaining=0 and multi-hour reset
    const { mockFetch: fetchB, calls: callsB } = createMockFetch(() =>
      jsonResponse(
        429,
        {
          error: {
            code: 429,
            message: "Rate limit exceeded",
          },
        },
        {
          "x-ratelimit-limit": "50",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": sixHoursLaterMs,
        },
      ),
    );

    const providerB = new OpenRouterAnalysisProvider({
      fetch: fetchB,
      now: () => FIXED_NOW_MS,
    });

    const outcomeB = await captureErrorLogs(() =>
      providerB.analyzePullRequest(buildSampleContext()),
    );

    assert.equal(callsB.length, 1);
    assert.ok(outcomeB.thrown instanceof OpenRouterProviderError);
    assert.equal(outcomeB.thrown.errorCategory, "daily_quota");
    assert.equal(outcomeB.thrown.limitSource, "daily_quota");
  });

  test("honors short bounded Retry-After at most once for transient non-daily 429", async () => {
    process.env.OPENROUTER_MODEL = "google/gemma-4-31b-it:free";

    const validPayload = {
      choices: [
        {
          message: {
            content: JSON.stringify({
              summary: "Session expiry check added cleanly.",
              overallStatus: "no_significant_concerns",
              findings: [],
            }),
          },
        },
      ],
    };

    const { mockFetch, calls } = createMockFetch((callIndex) => {
      if (callIndex === 0) {
        return jsonResponse(
          429,
          {
            error: {
              code: 429,
              message: "Provider returned error",
              metadata: { provider_name: "Google AI Studio" },
            },
          },
          { "retry-after": "2" },
        );
      }
      return jsonResponse(200, validPayload);
    });

    const sleepCalls: number[] = [];
    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => FIXED_NOW_MS,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const result = await provider.analyzePullRequest(buildSampleContext());
    assert.equal(calls.length, 2);
    assert.deepEqual(sleepCalls, [2000]);
    assert.equal(result.overallStatus, "no_significant_concerns");
  });

  test("handles bare 429 responses with missing rate-limit metadata cleanly", async () => {
    const { mockFetch, calls } = createMockFetch(
      () => new Response("Too Many Requests", { status: 429 }),
    );

    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => FIXED_NOW_MS,
      sleep: async () => {},
    });

    const { thrown, parsedEvents } = await captureErrorLogs(() =>
      provider.analyzePullRequest(buildSampleContext()),
    );

    assert.equal(calls.length, 1);
    assert.ok(thrown instanceof OpenRouterProviderError);
    assert.equal(thrown.httpStatus, 429);
    assert.equal(thrown.errorCategory, "rate_limit");
    assert.equal(thrown.limitSource, "unknown");
    assert.equal(
      thrown.message,
      "OpenRouter rate limit exceeded. Wait and retry analysis.",
    );

    const failedLog = parsedEvents.find((e) => e.event === "ai_request_failed");
    assert.ok(failedLog);
    assert.equal(failedLog.httpStatus, 429);
    assert.equal(failedLog.requestId, null);
    assert.equal(failedLog.providerErrorCode, null);
    assert.equal(failedLog.upstreamProvider, null);
    assert.equal(failedLog.retryAfter, null);
    assert.equal(failedLog.rateLimitLimit, null);
    assert.equal(failedLog.rateLimitRemaining, null);
    assert.equal(failedLog.rateLimitReset, null);
    assert.equal(failedLog.limitSource, "unknown");
  });

  test("logs only allowlisted sanitized diagnostics and never leaks keys, headers, or raw bodies", async () => {
    process.env.OPENROUTER_MODEL = "google/gemma-4-31b-it:free";
    const leakedJwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.superSecretSig";
    const leakedGoogleKey = ["AI", "za", "_FAKE_TEST_FIXTURE_NOT_REAL"].join(
      "",
    );
    const rawBodyCanary = "UNSANITIZED_RAW_RESPONSE_BODY_CANARY";
    const cookieSecretCanary = "session_cookie_secret_value_xyz";

    const { mockFetch } = createMockFetch(() =>
      jsonResponse(
        502,
        {
          error: {
            code: "upstream_bad_gateway",
            message: `Upstream failed with key ${TEST_API_KEY}, Bearer ${leakedJwt}, Authorization: Token customSecret777, api_key=${leakedGoogleKey}`,
            metadata: {
              provider_name: "Google AI Studio",
              raw: JSON.stringify({
                canary: rawBodyCanary,
                upstreamKey: leakedGoogleKey,
              }),
            },
          },
        },
        {
          "x-request-id": "req_sec_check_1",
          "set-cookie": `sid=${cookieSecretCanary}; HttpOnly`,
          authorization: `Bearer ${TEST_API_KEY}`,
          "x-api-key": leakedGoogleKey,
        },
      ),
    );

    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => FIXED_NOW_MS,
      sleep: async () => {},
    });

    const { thrown, lines, parsedEvents } = await captureErrorLogs(() =>
      provider.analyzePullRequest(buildSampleContext()),
    );

    assert.ok(thrown instanceof Error);
    const combinedOutput = `${lines.join("\n")}\n${thrown.message}`;

    assert.ok(!combinedOutput.includes(TEST_API_KEY), "Must redact configured OPENROUTER_API_KEY");
    assert.ok(!combinedOutput.includes(leakedJwt), "Must redact Bearer JWTs");
    assert.ok(!combinedOutput.includes("customSecret777"), "Must redact Authorization header values");
    assert.ok(!combinedOutput.includes(leakedGoogleKey), "Must redact upstream API keys");
    assert.ok(!combinedOutput.includes(rawBodyCanary), "Must not log raw response bodies");
    assert.ok(!combinedOutput.includes(cookieSecretCanary), "Must not log non-allowlisted headers");
    assert.ok(
      !combinedOutput.includes("PRIVATE_DIFF_MARKER_DO_NOT_LOG_IN_DIAGNOSTICS"),
      "Must not log request prompt payloads",
    );

    const failedLog = parsedEvents.find((e) => e.event === "ai_request_failed");
    assert.ok(failedLog);
    assert.equal(failedLog.provider, "openrouter");
    assert.equal(failedLog.model, "google/gemma-4-31b-it:free");
    assert.equal(failedLog.headSha, FULL_HEAD_SHA.slice(0, 12));
    assert.equal(failedLog.httpStatus, 502);
    assert.equal(failedLog.requestId, "req_sec_check_1");
    assert.equal(failedLog.providerErrorCode, "upstream_bad_gateway");
    assert.equal(failedLog.upstreamProvider, "Google AI Studio");
    assert.match(String(failedLog.errorMessage), /\[REDACTED\]/);

    // Direct helper checks for standalone prefix redaction, query-string secrets, and normal text
    assert.notEqual(
      leakedGoogleKey.length,
      39,
      "Synthetic fixture must not have the 39-character Google API key length",
    );
    assert.equal(
      sanitizeOpenRouterDiagnosticText(
        `Upstream rejected ${leakedGoogleKey} during call`,
      ),
      "Upstream rejected [REDACTED] during call",
    );
    assert.equal(
      sanitizeOpenRouterDiagnosticText(
        "Failed calling https://host/v1?api_key=mySecretKey123&mode=json (max_tokens: 4096)",
      ),
      "Failed calling https://host/v1?api_key=[REDACTED]&mode=json (max_tokens: 4096)",
    );
  });

  test("isConfigured() requires both OPENROUTER_API_KEY and OPENROUTER_MODEL", async () => {
    const { mockFetch, calls } = createMockFetch(() =>
      jsonResponse(200, { choices: [] }),
    );
    const provider = new OpenRouterAnalysisProvider({ fetch: mockFetch });

    assert.equal(provider.isConfigured(), true);

    delete process.env.OPENROUTER_MODEL;
    assert.equal(provider.isConfigured(), false);
    await assert.rejects(
      () => provider.analyzePullRequest(buildSampleContext()),
      /OPENROUTER_API_KEY and OPENROUTER_MODEL/,
    );
    assert.equal(calls.length, 0);

    process.env.OPENROUTER_MODEL = "   ";
    assert.equal(provider.isConfigured(), false);

    process.env.OPENROUTER_MODEL = TEST_MODEL;
    delete process.env.OPENROUTER_API_KEY;
    assert.equal(provider.isConfigured(), false);

    process.env.OPENROUTER_API_KEY = "   ";
    assert.equal(provider.isConfigured(), false);
  });

  test("selects response_format per model class (json_schema only for STRUCTURED_OUTPUT_MODELS, json_object otherwise)", async () => {
    // 1. Direct helper checks across all model classes
    assert.deepEqual(
      [...STRUCTURED_OUTPUT_MODELS].sort(),
      [
        "liquid/lfm-3-1.7b:free",
        "meta/muse-ember-1.1:free",
        "nvidia/nemotron-3.5-super-vl:free",
        "particle-ai/particle-1:free",
      ],
    );
    assert.deepEqual(
      [...JSON_OBJECT_ONLY_MODELS].sort(),
      [
        "google/gemma-4-26b-a4b-it:free",
        "google/gemma-4-31b-it:free",
      ],
    );

    for (const model of STRUCTURED_OUTPUT_MODELS) {
      const format = buildOpenRouterResponseFormat(model);
      assert.equal(format.type, "json_schema");
      if (format.type === "json_schema") {
        assert.equal(format.json_schema.strict, true);
        assert.equal(format.json_schema.name, "pr_analysis");
      }
    }
    assert.equal(
      buildOpenRouterResponseFormat("  META/MUSE-EMBER-1.1:FREE  ").type,
      "json_schema",
    );

    for (const model of JSON_OBJECT_ONLY_MODELS) {
      assert.deepEqual(buildOpenRouterResponseFormat(model), {
        type: "json_object",
      });
    }
    assert.deepEqual(
      buildOpenRouterResponseFormat("  GOOGLE/GEMMA-4-31B-IT:FREE "),
      { type: "json_object" },
    );

    // Unlisted / unknown models default to json_object
    assert.deepEqual(buildOpenRouterResponseFormat("google/gemma-4-31b-it"), {
      type: "json_object",
    });
    assert.deepEqual(buildOpenRouterResponseFormat("unknown/model:free"), {
      type: "json_object",
    });

    // 2. End-to-end request construction check for a structured-output model
    process.env.OPENROUTER_MODEL = "meta/muse-ember-1.1:free";
    const { mockFetch: structuredFetch, calls: structuredCalls } =
      createMockFetch(() =>
        jsonResponse(200, {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: "Checked session validation logic.",
                  overallStatus: "no_significant_concerns",
                  findings: [],
                }),
              },
            },
          ],
        }),
      );

    const structuredProvider = new OpenRouterAnalysisProvider({
      fetch: structuredFetch,
    });
    const structuredResult = await structuredProvider.analyzePullRequest(
      buildSampleContext(),
    );

    assert.equal(structuredCalls.length, 1);
    assert.equal(
      structuredCalls[0].bodyJson.model,
      "meta/muse-ember-1.1:free",
    );
    assert.equal(
      (structuredCalls[0].bodyJson.response_format as { type: string }).type,
      "json_schema",
    );
    assert.equal(structuredResult.model, "meta/muse-ember-1.1:free");

    // 3. End-to-end request construction & normalization check for Gemma free
    process.env.OPENROUTER_MODEL = "google/gemma-4-31b-it:free";
    const { mockFetch, calls } = createMockFetch(() =>
      jsonResponse(200, {
        choices: [
          {
            message: {
              content:
                "```json\n" +
                JSON.stringify({
                  summary: "Checked session validation logic.",
                  overallStatus: "review_recommended",
                  findings: [
                    {
                      category: "security",
                      severity: "Medium",
                      title: "Verify clock skew tolerance",
                      summary: "Expiry check has no skew allowance.",
                      explanation: "Strict timestamp checks can reject slightly skewed tokens.",
                      evidence: "src/auth/session.ts adds strict expiry throw.",
                      affectedFiles: ["src/auth/session.ts"],
                      confidence: 0.75,
                      isInference: true,
                    },
                  ],
                }) +
                "\n```",
            },
          },
        ],
      }),
    );

    const provider = new OpenRouterAnalysisProvider({ fetch: mockFetch });
    const result = await provider.analyzePullRequest(buildSampleContext());

    assert.equal(calls.length, 1);
    assert.equal(calls[0].bodyJson.model, "google/gemma-4-31b-it:free");
    assert.equal(calls[0].bodyJson.temperature, 0.2);
    assert.deepEqual(calls[0].bodyJson.response_format, {
      type: "json_object",
    });
    assert.ok(Array.isArray(calls[0].bodyJson.messages));
    assert.equal((calls[0].bodyJson.messages as unknown[]).length, 2);

    assert.equal(result.model, "google/gemma-4-31b-it:free");
    assert.equal(result.provider, "openrouter");
    assert.equal(result.overallStatus, "review_recommended");
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].category, "SECURITY");
    assert.equal(result.findings[0].severity, "medium");
  });

  test("rejects malformed JSON and schema-invalid responses in Gemma json_object mode", async () => {
    process.env.OPENROUTER_MODEL = "google/gemma-4-31b-it:free";

    const runWithContent = async (content: string) => {
      const { mockFetch } = createMockFetch(() =>
        jsonResponse(200, {
          choices: [{ message: { content } }],
        }),
      );
      const provider = new OpenRouterAnalysisProvider({ fetch: mockFetch });
      return provider.analyzePullRequest(buildSampleContext());
    };

    // 1. Empty output
    await assert.rejects(
      () => runWithContent("   "),
      (err: unknown) =>
        err instanceof AiProviderError &&
        err.category === "invalid_response" &&
        err.retryable === false &&
        err.model === "google/gemma-4-31b-it:free" &&
        /OpenRouter returned empty content/.test(err.message),
    );

    // 2. Truncated / malformed JSON
    await assert.rejects(
      () => runWithContent('{"summary": "unterminated'),
      (err: unknown) =>
        err instanceof AiProviderError &&
        err.category === "invalid_response" &&
        err.retryable === false &&
        err.model === "google/gemma-4-31b-it:free" &&
        /OpenRouter returned non-JSON content/.test(err.message),
    );

    // 3. Plain prose instead of JSON
    await assert.rejects(
      () => runWithContent("Here is a plain-text review without JSON."),
      (err: unknown) =>
        err instanceof AiProviderError &&
        err.category === "invalid_response" &&
        err.retryable === false &&
        err.model === "google/gemma-4-31b-it:free" &&
        /OpenRouter returned non-JSON content/.test(err.message),
    );

    // 4. Valid JSON, wrong top-level shape (array instead of object)
    await assert.rejects(
      () => runWithContent('[{"summary": "wrong root type"}]'),
      (err: unknown) =>
        err instanceof AiProviderError &&
        err.category === "schema_mismatch" &&
        err.retryable === false &&
        err.model === "google/gemma-4-31b-it:free" &&
        /AI response failed validation:/.test(err.message),
    );

    // 5. Valid JSON object violating Zod schema (empty required summary)
    await assert.rejects(
      () =>
        runWithContent(
          JSON.stringify({
            summary: "",
            overallStatus: "no_significant_concerns",
            findings: [],
          }),
        ),
      (err: unknown) =>
        err instanceof AiProviderError &&
        err.category === "schema_mismatch" &&
        err.retryable === false &&
        err.model === "google/gemma-4-31b-it:free" &&
        /AI response failed validation:.*summary/.test(err.message),
    );

    // 6. Valid JSON object violating finding item schema (empty required finding title)
    await assert.rejects(
      () =>
        runWithContent(
          JSON.stringify({
            summary: "Valid top-level summary",
            overallStatus: "review_recommended",
            findings: [
              {
                category: "SECURITY",
                severity: "high",
                title: "",
                summary: "Valid finding summary",
                explanation: "Valid explanation",
                evidence: "src/auth/session.ts",
                affectedFiles: ["src/auth/session.ts"],
                confidence: 0.8,
                isInference: false,
              },
            ],
          }),
        ),
      (err: unknown) =>
        err instanceof AiProviderError &&
        err.category === "schema_mismatch" &&
        err.retryable === false &&
        err.model === "google/gemma-4-31b-it:free" &&
        /AI response failed validation:.*findings\.0\.title/.test(err.message),
    );
  });

  test("retries after timeout and succeeds on subsequent attempt", async () => {
    process.env.OPENROUTER_MODEL = "meta/muse-ember-1.1:free";

    const validPayload = {
      choices: [
        {
          message: {
            content: JSON.stringify({
              summary: "Recovered cleanly after transient timeout.",
              overallStatus: "no_significant_concerns",
              findings: [],
            }),
          },
        },
      ],
    };

    let currentTime = FIXED_NOW_MS;
    const { mockFetch, calls } = createMockFetch((callIndex) => {
      currentTime += 500;
      if (callIndex === 0) {
        const timeoutErr = new Error("Request timed out");
        timeoutErr.name = "AbortError";
        throw timeoutErr;
      }
      return jsonResponse(200, validPayload);
    });

    const sleepCalls: number[] = [];
    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => currentTime,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        currentTime += ms;
      },
    });

    const { result, parsedEvents } = await captureErrorLogs(() =>
      provider.analyzePullRequest(buildSampleContext()),
    );

    assert.ok(result, "Expected analysis to succeed after timeout retry");
    assert.equal(calls.length, 2);
    assert.equal(sleepCalls.length, 1);
    assert.ok(
      sleepCalls[0] >= 1_000 && sleepCalls[0] <= 1_250,
      `Expected backoff in [1000, 1250]ms, got ${sleepCalls[0]}`,
    );
    assert.equal(result.model, "meta/muse-ember-1.1:free");
    assert.equal(result.overallStatus, "no_significant_concerns");

    const failedLog = parsedEvents.find((e) => e.event === "ai_request_failed");
    assert.ok(failedLog);
    assert.equal(failedLog.provider, "openrouter");
    assert.equal(failedLog.model, "meta/muse-ember-1.1:free");
    assert.equal(failedLog.attempt, 1);
    assert.equal(failedLog.category, "timeout");
    assert.equal(failedLog.httpStatus, null);
    assert.equal(typeof failedLog.durationMs, "number");
  });

  test("throws AiProviderError with upstream_5xx after 3 attempts on repeated 503s", async () => {
    process.env.OPENROUTER_MODEL = "meta/muse-ember-1.1:free";

    let currentTime = FIXED_NOW_MS;
    const { mockFetch, calls } = createMockFetch(() => {
      currentTime += 250;
      return jsonResponse(503, {
        error: { code: 503, message: "Upstream service temporarily unavailable" },
      });
    });

    const sleepCalls: number[] = [];
    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => currentTime,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        currentTime += ms;
      },
    });

    const { thrown, parsedEvents } = await captureErrorLogs(() =>
      provider.analyzePullRequest(buildSampleContext()),
    );

    assert.equal(calls.length, 3, "Expected 3 total attempts (1 + 2 retries)");
    assert.equal(sleepCalls.length, 2);
    assert.ok(
      sleepCalls[0] >= 1_000 && sleepCalls[0] <= 1_250,
      `Expected first backoff in [1000, 1250]ms, got ${sleepCalls[0]}`,
    );
    assert.ok(
      sleepCalls[1] >= 2_000 && sleepCalls[1] <= 2_250,
      `Expected second backoff in [2000, 2250]ms, got ${sleepCalls[1]}`,
    );

    assert.ok(thrown instanceof AiProviderError);
    assert.equal(thrown.category, "upstream_5xx");
    assert.equal(thrown.retryable, true);
    assert.equal(thrown.model, "meta/muse-ember-1.1:free");
    assert.equal(thrown.httpStatus, 503);

    const failedLogs = parsedEvents.filter(
      (e) => e.event === "ai_request_failed",
    );
    assert.equal(failedLogs.length, 3);
    assert.deepEqual(
      failedLogs.map((e) => e.attempt),
      [1, 2, 3],
    );
    for (const log of failedLogs) {
      assert.equal(log.provider, "openrouter");
      assert.equal(log.model, "meta/muse-ember-1.1:free");
      assert.equal(log.category, "upstream_5xx");
      assert.equal(log.httpStatus, 503);
      assert.equal(typeof log.durationMs, "number");
    }
  });

  test("falls back to next allowlisted model with its response_format on model_unavailable", async () => {
    process.env.OPENROUTER_MODEL = "meta/muse-ember-1.1:free";
    process.env.OPENROUTER_FALLBACK_MODELS = "google/gemma-4-31b-it:free";

    const validPayload = {
      choices: [
        {
          message: {
            content: JSON.stringify({
              summary: "Analyzed via Gemma fallback model.",
              overallStatus: "no_significant_concerns",
              findings: [],
            }),
          },
        },
      ],
    };

    const { mockFetch, calls } = createMockFetch((callIndex) => {
      if (callIndex === 0) {
        return jsonResponse(404, {
          error: {
            code: 404,
            message: "No endpoints found for meta/muse-ember-1.1:free",
          },
        });
      }
      return jsonResponse(200, validPayload);
    });

    const sleepCalls: number[] = [];
    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => FIXED_NOW_MS,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const { result } = await captureErrorLogs(() =>
      provider.analyzePullRequest(buildSampleContext()),
    );

    assert.ok(result, "Expected fallback model to succeed");
    assert.equal(calls.length, 2);
    assert.deepEqual(
      sleepCalls,
      [],
      "model_unavailable must move to fallback immediately without retrying same model",
    );
    assert.equal(calls[0].bodyJson.model, "meta/muse-ember-1.1:free");
    assert.equal(
      (calls[0].bodyJson.response_format as { type: string }).type,
      "json_schema",
    );
    assert.equal(calls[1].bodyJson.model, "google/gemma-4-31b-it:free");
    assert.deepEqual(calls[1].bodyJson.response_format, {
      type: "json_object",
    });
    assert.equal(result.model, "google/gemma-4-31b-it:free");
  });

  test("skips non-allowlisted fallback models", async () => {
    process.env.OPENROUTER_MODEL = "meta/muse-ember-1.1:free";
    process.env.OPENROUTER_FALLBACK_MODELS =
      "openai/gpt-4o, anthropic/claude-3.5-sonnet, google/gemma-4-26b-a4b-it:free";

    const validPayload = {
      choices: [
        {
          message: {
            content: JSON.stringify({
              summary: "Used allowlisted fallback only.",
              overallStatus: "no_significant_concerns",
              findings: [],
            }),
          },
        },
      ],
    };

    const { mockFetch, calls } = createMockFetch((callIndex) => {
      if (callIndex === 0) {
        return jsonResponse(404, {
          error: {
            code: 404,
            message: "No endpoints found for meta/muse-ember-1.1:free",
          },
        });
      }
      return jsonResponse(200, validPayload);
    });

    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => FIXED_NOW_MS,
      sleep: async () => {},
    });

    const { result } = await captureErrorLogs(() =>
      provider.analyzePullRequest(buildSampleContext()),
    );

    assert.ok(result);
    assert.equal(calls.length, 2);
    assert.deepEqual(
      calls.map((c) => c.bodyJson.model),
      ["meta/muse-ember-1.1:free", "google/gemma-4-26b-a4b-it:free"],
    );
    assert.deepEqual(calls[1].bodyJson.response_format, {
      type: "json_object",
    });
    assert.equal(result.model, "google/gemma-4-26b-a4b-it:free");

    // When only non-allowlisted fallbacks are configured, fail with model_unavailable without calling them
    process.env.OPENROUTER_FALLBACK_MODELS = "openai/gpt-4o, paid/model";
    const { mockFetch: onlyInvalidFetch, calls: onlyInvalidCalls } =
      createMockFetch(() =>
        jsonResponse(404, {
          error: {
            code: 404,
            message: "No endpoints found for meta/muse-ember-1.1:free",
          },
        }),
      );

    const providerOnlyInvalid = new OpenRouterAnalysisProvider({
      fetch: onlyInvalidFetch,
      now: () => FIXED_NOW_MS,
      sleep: async () => {},
    });

    const { thrown } = await captureErrorLogs(() =>
      providerOnlyInvalid.analyzePullRequest(buildSampleContext()),
    );

    assert.equal(onlyInvalidCalls.length, 1);
    assert.ok(thrown instanceof AiProviderError);
    assert.equal(thrown.category, "model_unavailable");
    assert.equal(thrown.model, "meta/muse-ember-1.1:free");
  });

  test("falls back after exhausted upstream_5xx and stops when 240s deadline would be exceeded", async () => {
    // Sub-case A: exhausted 503s on primary move to allowlisted fallback with json_schema
    process.env.OPENROUTER_MODEL = "google/gemma-4-31b-it:free";
    process.env.OPENROUTER_FALLBACK_MODELS =
      "nvidia/nemotron-3.5-super-vl:free";

    const validPayload = {
      choices: [
        {
          message: {
            content: JSON.stringify({
              summary: "Succeeded on structured fallback after primary 503s.",
              overallStatus: "no_significant_concerns",
              findings: [],
            }),
          },
        },
      ],
    };

    const { mockFetch: fallbackFetch, calls: fallbackCalls } = createMockFetch(
      (callIndex) => {
        if (callIndex < 3) {
          return jsonResponse(503, {
            error: { code: 503, message: "Upstream temporarily overloaded" },
          });
        }
        return jsonResponse(200, validPayload);
      },
    );

    const providerFallback = new OpenRouterAnalysisProvider({
      fetch: fallbackFetch,
      now: () => FIXED_NOW_MS,
      sleep: async () => {},
    });

    const { result } = await captureErrorLogs(() =>
      providerFallback.analyzePullRequest(buildSampleContext()),
    );

    assert.ok(result);
    assert.equal(fallbackCalls.length, 4);
    assert.equal(
      fallbackCalls[3].bodyJson.model,
      "nvidia/nemotron-3.5-super-vl:free",
    );
    assert.equal(
      (fallbackCalls[3].bodyJson.response_format as { type: string }).type,
      "json_schema",
    );
    assert.equal(result.model, "nvidia/nemotron-3.5-super-vl:free");

    // Sub-case B: stop retrying when backoff would exceed the 240s total deadline
    process.env.OPENROUTER_MODEL = "meta/muse-ember-1.1:free";
    delete process.env.OPENROUTER_FALLBACK_MODELS;

    let clock = FIXED_NOW_MS;
    const { mockFetch: deadlineFetch, calls: deadlineCalls } = createMockFetch(
      () => {
        clock = FIXED_NOW_MS + OPENROUTER_TOTAL_DEADLINE_MS - 500;
        return jsonResponse(503, {
          error: { code: 503, message: "Upstream temporarily overloaded" },
        });
      },
    );

    const deadlineSleeps: number[] = [];
    const providerDeadline = new OpenRouterAnalysisProvider({
      fetch: deadlineFetch,
      now: () => clock,
      sleep: async (ms) => {
        deadlineSleeps.push(ms);
        clock += ms;
      },
    });

    const { thrown } = await captureErrorLogs(() =>
      providerDeadline.analyzePullRequest(buildSampleContext()),
    );

    assert.equal(deadlineCalls.length, 1);
    assert.deepEqual(deadlineSleeps, []);
    assert.ok(thrown instanceof AiProviderError);
    assert.equal(thrown.category, "upstream_5xx");
  });
});
