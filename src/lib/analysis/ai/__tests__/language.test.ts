/**
 * Unit tests for English output detection and OpenRouter non-English retry enforcement.
 *
 * Run:
 *   node --no-warnings --import ./scripts/ts-test-loader.mjs --test src/lib/analysis/ai/__tests__/language.test.ts
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { AiProviderError } from "@/lib/analysis/ai/errors";
import {
  aiResultIsEnglish,
  isLikelyEnglish,
} from "@/lib/analysis/ai/language";
import { OpenRouterAnalysisProvider } from "@/lib/analysis/ai/openrouter-provider";
import {
  ANALYSIS_SYSTEM_PROMPT,
  buildAnalysisUserPrompt,
} from "@/lib/analysis/ai/prompts";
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
        patchExcerpt:
          "@@ -1,3 +1,5 @@\n+if (expired) throw new Error('expired');",
      },
    ],
    aiContextText: "Diff context for session validation.",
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
    lines.push(
      args.map((a) => (typeof a === "string" ? a : String(a))).join(" "),
    );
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

describe("language detection", () => {
  test("returns false for Chinese summary", () => {
    const chineseSummary =
      "此拉取请求修改了身份验证逻辑，增加了会话过期检查，以确保过期的令牌无法被继续刷新和使用。";

    assert.equal(isLikelyEnglish(chineseSummary), false);
    assert.equal(
      aiResultIsEnglish({
        summary: chineseSummary,
        findings: [],
      }),
      false,
    );
  });

  test("returns true for English prose with Chinese file path in backticks", () => {
    const text =
      "Updated `src/中文目录/身份验证和令牌刷新处理模块/配置文件.ts` to validate session expiry before refreshing tokens.";

    assert.equal(isLikelyEnglish(text), true);
    assert.equal(
      aiResultIsEnglish({
        summary: text,
        findings: [
          {
            title: "Verify token expiry in `src/中文目录/会话检查.ts`",
            summary:
              "Strict expiry checks were added to `src/中文目录/会话检查.ts`.",
            explanation:
              "Review clock skew tolerance when validating tokens loaded from `src/中文目录/会话检查.ts`.",
          },
        ],
      }),
      true,
    );
  });

  test("returns true for short strings with fewer than 20 Unicode letters", () => {
    assert.equal(isLikelyEnglish(""), true);
    assert.equal(isLikelyEnglish("OK"), true);
    assert.equal(isLikelyEnglish("修复了认证问题。"), true);
    assert.equal(isLikelyEnglish("12345 / !@#$%"), true);
    assert.equal(
      aiResultIsEnglish({
        summary: "简短摘要",
        findings: [],
      }),
      true,
    );
  });

  test("ignores fenced code blocks, URLs, and path-like tokens", () => {
    const textWithCodeAndUrls = [
      "Updated authentication handling in src/auth/session.ts and package.json.",
      "See https://example.com/文档/认证说明 for reference details.",
      "```ts",
      'const 错误信息 = "这是一段非常长的中文注释和字符串用来验证代码块过滤";',
      "```",
    ].join("\n");

    assert.equal(isLikelyEnglish(textWithCodeAndUrls), true);
  });

  test("detects non-English finding fields even when summary is English", () => {
    assert.equal(
      aiResultIsEnglish({
        summary:
          "This pull request updates authentication session validation and error handling.",
        findings: [
          {
            title: "Session expiry check",
            summary: "Adds expiry validation before token refresh.",
            explanation:
              "此处的会话过期校验没有考虑服务器之间的时钟偏移问题，可能导致有效令牌被错误拒绝。",
          },
        ],
      }),
      false,
    );
  });

  test("prompts explicitly instruct English-only output", () => {
    assert.ok(
      ANALYSIS_SYSTEM_PROMPT.includes(
        "14. Write every string value in English, even if the pull request content is in another language.",
      ),
    );
    assert.ok(
      buildAnalysisUserPrompt(buildSampleContext()).includes(
        "Respond in English only.",
      ),
    );
  });
});

describe("OpenRouterAnalysisProvider English enforcement", () => {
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

  test("retries once with assistant + English instruction when first response is Chinese and succeeds on English retry", async () => {
    const chineseContent = JSON.stringify({
      summary:
        "此拉取请求修改了身份验证逻辑，增加了会话过期检查，以确保过期的令牌无法被继续刷新。",
      overallStatus: "no_significant_concerns",
      findings: [],
    });
    const englishContent = JSON.stringify({
      summary:
        "This pull request adds session expiry validation before refreshing tokens.",
      overallStatus: "no_significant_concerns",
      findings: [],
    });

    const { mockFetch, calls } = createMockFetch((callIndex) => {
      if (callIndex === 0) {
        return jsonResponse(200, {
          choices: [{ message: { content: chineseContent } }],
        });
      }
      return jsonResponse(200, {
        choices: [{ message: { content: englishContent } }],
      });
    });

    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => FIXED_NOW_MS,
      sleep: async () => {},
    });

    const result = await provider.analyzePullRequest(buildSampleContext());

    assert.equal(calls.length, 2);
    assert.equal(result.provider, "openrouter");
    assert.equal(result.model, TEST_MODEL);
    assert.equal(
      result.summary,
      "This pull request adds session expiry validation before refreshing tokens.",
    );

    const retryMessages = calls[1].bodyJson.messages as Array<{
      role: string;
      content: string;
    }>;
    assert.equal(retryMessages.length, 4);
    assert.equal(retryMessages[0].role, "system");
    assert.equal(retryMessages[1].role, "user");
    assert.deepEqual(retryMessages[2], {
      role: "assistant",
      content: chineseContent,
    });
    assert.deepEqual(retryMessages[3], {
      role: "user",
      content:
        "Your previous answer was not in English. Respond again with the same JSON schema, in English only.",
    });
  });

  test("throws AiProviderError with category non_english when both initial and retry responses are Chinese", async () => {
    const chineseContent = JSON.stringify({
      summary:
        "此拉取请求修改了身份验证逻辑，增加了会话过期检查，以确保过期的令牌无法被继续刷新。",
      overallStatus: "no_significant_concerns",
      findings: [],
    });

    const { mockFetch, calls } = createMockFetch(() =>
      jsonResponse(200, {
        choices: [{ message: { content: chineseContent } }],
      }),
    );

    const provider = new OpenRouterAnalysisProvider({
      fetch: mockFetch,
      now: () => FIXED_NOW_MS,
      sleep: async () => {},
    });

    const { thrown, parsedEvents } = await captureErrorLogs(() =>
      provider.analyzePullRequest(buildSampleContext()),
    );

    assert.equal(calls.length, 2, "Expected exactly one retry request");
    assert.ok(thrown instanceof AiProviderError);
    assert.equal(thrown.category, "non_english");
    assert.equal(thrown.retryable, false);
    assert.equal(thrown.model, TEST_MODEL);
    assert.equal(thrown.httpStatus, 200);

    const failedLog = parsedEvents.find((e) => e.event === "ai_request_failed");
    assert.ok(failedLog);
    assert.equal(failedLog.category, "non_english");
  });
});
