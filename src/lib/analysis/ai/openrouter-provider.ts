import OpenAI from "openai";

import {
  AiProviderError,
  type AiProviderErrorCategory,
  isRetryableAiErrorCategory,
  mapOpenRouterErrorCategory,
} from "@/lib/analysis/ai/errors";
import { aiResultIsEnglish } from "@/lib/analysis/ai/language";
import {
  ANALYSIS_SYSTEM_PROMPT,
  buildAnalysisUserPrompt,
} from "@/lib/analysis/ai/prompts";
import { normalizeAiAnalysisPayload } from "@/lib/analysis/ai/normalize";
import { aiAnalysisResponseSchema } from "@/lib/analysis/ai/schema";
import type { AiAnalysisProvider } from "@/lib/analysis/ai/types";
import { logAnalysis } from "@/lib/analysis/log";
import type { AnalysisContext, AiAnalysisResult } from "@/lib/analysis/types";
import { getAppUrl } from "@/lib/app-url";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

const NON_ENGLISH_RETRY_PROMPT =
  "Your previous answer was not in English. Respond again with the same JSON schema, in English only.";

/** Per-request OpenAI SDK timeout (ms). */
export const OPENROUTER_REQUEST_TIMEOUT_MS = 90_000;

/** Total wall-clock deadline (ms) across all attempts and fallback models. */
export const OPENROUTER_TOTAL_DEADLINE_MS = 240_000;

/** Maximum extra attempts for retryable `timeout` and `upstream_5xx` failures. */
export const MAX_OPENROUTER_RETRIES = 2;

/**
 * Maximum application-level retries on transient 429s when the response
 * explicitly supplies a short, bounded `Retry-After` header.
 */
export const MAX_OPENROUTER_RATE_LIMIT_RETRIES = 1;

/** Maximum `Retry-After` delay (ms) honored in-process; longer waits fail fast. */
export const MAX_OPENROUTER_RETRY_AFTER_MS = 5_000;

/** Reset windows beyond 5 minutes indicate multi-minute or daily quota exhaustion. */
const DAILY_QUOTA_MIN_RESET_MS = 5 * 60 * 1000;

/**
 * Free OpenRouter models verified (2026-12-08 against
 * https://openrouter.ai/api/v1/models) to support strict `json_schema`
 * (`structured_outputs`).
 */
export const STRUCTURED_OUTPUT_MODELS = new Set([
  "meta/muse-ember-1.1:free",
  "liquid/lfm-3-1.7b:free",
  "particle-ai/particle-1:free",
  "nvidia/nemotron-3.5-super-vl:free",
]);

/**
 * Free OpenRouter models verified (2026-12-08 against
 * https://openrouter.ai/api/v1/models) to support `response_format`
 * (`json_object`) without supporting strict `json_schema`
 * (`structured_outputs`).
 */
export const JSON_OBJECT_ONLY_MODELS = new Set([
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
]);

/**
 * JSON Schema matching `aiAnalysisResponseSchema` for OpenRouter structured output.
 * Kept in sync with Zod validation in schema.ts.
 */
const ANALYSIS_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    overallStatus: {
      type: "string",
      enum: [
        "no_significant_concerns",
        "review_recommended",
        "high_risk_concerns",
      ],
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          category: {
            type: "string",
            enum: [
              "SECURITY",
              "DATA",
              "AUTHENTICATION",
              "PERFORMANCE",
              "RELIABILITY",
              "DATABASE",
              "API",
              "DEPENDENCY",
              "CONFIGURATION",
              "MAINTAINABILITY",
              "SCOPE",
              "OTHER",
            ],
          },
          severity: {
            type: "string",
            enum: ["info", "low", "medium", "high", "critical"],
          },
          title: { type: "string" },
          summary: { type: "string" },
          explanation: { type: "string" },
          evidence: { type: "string" },
          affectedFiles: {
            type: "array",
            items: { type: "string" },
          },
          confidence: {
            anyOf: [{ type: "number" }, { type: "null" }],
          },
          isInference: { type: "boolean" },
        },
        required: [
          "category",
          "severity",
          "title",
          "summary",
          "explanation",
          "evidence",
          "affectedFiles",
          "confidence",
          "isInference",
        ],
      },
    },
  },
  required: ["summary", "overallStatus", "findings"],
} as const;

export type OpenRouterResponseFormat =
  | { type: "json_object" }
  | {
      type: "json_schema";
      json_schema: {
        name: "pr_analysis";
        strict: true;
        schema: typeof ANALYSIS_JSON_SCHEMA;
      };
    };

export type OpenRouterRateLimitSource =
  | "daily_quota"
  | "gateway_rate_limit"
  | "upstream_provider"
  | "unknown";

export type OpenRouterErrorCategory =
  | "auth"
  | "rate_limit"
  | "daily_quota"
  | "model_unavailable"
  | "billing"
  | "timeout"
  | "bad_request"
  | "upstream_error"
  | "unknown";

/**
 * Sanitized, allowlisted diagnostic fields extracted from an OpenRouter failure.
 * Note: field names intentionally avoid `log.ts` SENSITIVE_KEY substrings
 * (`key`, `secret`, `token`, `password`, `authorization`, `private`, `pem`, `credential`).
 */
export interface OpenRouterErrorDiagnostics {
  httpStatus: number | null;
  requestId: string | null;
  providerErrorCode: string | null;
  upstreamProvider: string | null;
  errorMessage: string | null;
  retryAfter: string | null;
  rateLimitLimit: string | null;
  rateLimitRemaining: string | null;
  rateLimitReset: string | null;
  limitSource: OpenRouterRateLimitSource | null;
  errorCategory: OpenRouterErrorCategory;
}

export class OpenRouterProviderError extends AiProviderError {
  readonly errorCategory: OpenRouterErrorCategory;
  readonly limitSource: OpenRouterRateLimitSource | null;

  constructor(
    message: string,
    meta: {
      httpStatus: number | null;
      errorCategory: OpenRouterErrorCategory;
      limitSource: OpenRouterRateLimitSource | null;
      model?: string;
    },
  ) {
    const category = mapOpenRouterErrorCategory(meta.errorCategory);
    super(message, {
      category,
      retryable: isRetryableAiErrorCategory(category),
      model: meta.model ?? "",
      httpStatus: meta.httpStatus,
    });
    this.name = "OpenRouterProviderError";
    this.errorCategory = meta.errorCategory;
    this.limitSource = meta.limitSource;
  }
}

export interface OpenRouterProviderOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onClientCreated?: (client: OpenAI) => void;
}

function getModel(): string | null {
  return process.env.OPENROUTER_MODEL?.trim() || null;
}

/**
 * Parses `OPENROUTER_FALLBACK_MODELS` (comma-separated) and retains only
 * models explicitly allowlisted in `STRUCTURED_OUTPUT_MODELS` or
 * `JSON_OBJECT_ONLY_MODELS`, deduplicated against `primaryModel`.
 */
export function getAllowlistedFallbackModels(primaryModel: string): string[] {
  const raw = process.env.OPENROUTER_FALLBACK_MODELS;
  if (!raw?.trim()) return [];

  const seen = new Set<string>([primaryModel.trim().toLowerCase()]);
  const result: string[] = [];

  for (const part of raw.split(",")) {
    const normalized = part.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    if (
      !STRUCTURED_OUTPUT_MODELS.has(normalized) &&
      !JSON_OBJECT_ONLY_MODELS.has(normalized)
    ) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }

  return result;
}

/**
 * Select `response_format` for the configured OpenRouter model.
 * Uses strict `json_schema` only for models in `STRUCTURED_OUTPUT_MODELS`;
 * uses `{ type: "json_object" }` for everything else.
 */
export function buildOpenRouterResponseFormat(
  model: string,
): OpenRouterResponseFormat {
  const normalized = model.trim().toLowerCase();
  if (STRUCTURED_OUTPUT_MODELS.has(normalized)) {
    return {
      type: "json_schema",
      json_schema: {
        name: "pr_analysis",
        strict: true,
        schema: ANALYSIS_JSON_SCHEMA,
      },
    };
  }
  return { type: "json_object" };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * OpenRouter provider (OpenAI-compatible).
 * Requires both OPENROUTER_API_KEY and OPENROUTER_MODEL to be configured.
 * Server-side only — OPENROUTER_API_KEY must never reach the client.
 */
export class OpenRouterAnalysisProvider implements AiAnalysisProvider {
  readonly name = "openrouter";
  private readonly options: OpenRouterProviderOptions;

  constructor(options: OpenRouterProviderOptions = {}) {
    this.options = options;
  }

  isConfigured(): boolean {
    return Boolean(process.env.OPENROUTER_API_KEY?.trim() && getModel());
  }

  async analyzePullRequest(
    context: AnalysisContext,
  ): Promise<AiAnalysisResult> {
    const primaryModel = getModel();
    if (!this.isConfigured() || !primaryModel) {
      throw new Error(
        "OpenRouter is not configured. Set OPENROUTER_API_KEY and OPENROUTER_MODEL.",
      );
    }

    const now = this.options.now ?? Date.now;
    const sleep = this.options.sleep ?? defaultSleep;
    const random = this.options.random ?? Math.random;

    const client = new OpenAI({
      apiKey: process.env.OPENROUTER_API_KEY,
      baseURL: OPENROUTER_BASE_URL,
      timeout: OPENROUTER_REQUEST_TIMEOUT_MS,
      maxRetries: 0,
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      defaultHeaders: {
        "HTTP-Referer": getAppUrl(),
        "X-Title": "Agent PR Firewall",
      },
    });
    this.options.onClientCreated?.(client);

    const candidateModels = [
      primaryModel,
      ...getAllowlistedFallbackModels(primaryModel),
    ];
    const userPrompt = buildAnalysisUserPrompt(context);
    const startedAt = now();
    const deadlineAt = startedAt + OPENROUTER_TOTAL_DEADLINE_MS;

    let lastError: AiProviderError | null = null;

    for (
      let modelIndex = 0;
      modelIndex < candidateModels.length;
      modelIndex += 1
    ) {
      const activeModel = candidateModels[modelIndex];
      const hasNextFallback = modelIndex + 1 < candidateModels.length;
      const responseFormat = buildOpenRouterResponseFormat(activeModel);

      for (let attempt = 0; ; attempt += 1) {
        const attemptStartedAt =
          modelIndex === 0 && attempt === 0 ? startedAt : now();
        const remainingBeforeAttemptMs = deadlineAt - attemptStartedAt;
        if (remainingBeforeAttemptMs <= 0) {
          throw (
            lastError ??
            new AiProviderError(
              "OpenRouter request timed out. Retry analysis.",
              {
                category: "timeout",
                retryable: true,
                model: activeModel,
                httpStatus: null,
              },
            )
          );
        }

        const requestTimeoutMs = Math.min(
          OPENROUTER_REQUEST_TIMEOUT_MS,
          remainingBeforeAttemptMs,
        );

        let content: string | null | undefined;
        try {
          const requestOptions =
            requestTimeoutMs < OPENROUTER_REQUEST_TIMEOUT_MS
              ? { timeout: requestTimeoutMs }
              : undefined;
          const response = await client.chat.completions.create(
            {
              model: activeModel,
              temperature: 0.2,
              // Structured output or JSON mode per model capability; final output is still Zod-validated.
              response_format: responseFormat,
              messages: [
                { role: "system", content: ANALYSIS_SYSTEM_PROMPT },
                { role: "user", content: userPrompt },
              ],
            },
            requestOptions,
          );

          const inBandError = extractInBandOpenRouterError(response);
          if (inBandError) {
            throw inBandError;
          }

          content = response.choices?.[0]?.message?.content;
        } catch (err) {
          const currentNow = now();
          const attemptDurationMs = Math.max(0, currentNow - attemptStartedAt);
          const { error, diagnostics } = classifyOpenRouterError(
            err,
            currentNow,
            activeModel,
          );
          lastError = error;

          logAnalysis(
            "ai_request_failed",
            {
              headSha: context.commit.headSha,
              provider: this.name,
              model: activeModel,
              attempt: attempt + 1,
              attempts: attempt + 1,
              retryAttempted: attempt > 0,
              category: error.category,
              durationMs: attemptDurationMs,
              httpStatus: diagnostics.httpStatus,
              requestId: diagnostics.requestId,
              providerErrorCode: diagnostics.providerErrorCode,
              upstreamProvider: diagnostics.upstreamProvider,
              errorMessage: diagnostics.errorMessage,
              retryAfter: diagnostics.retryAfter,
              rateLimitLimit: diagnostics.rateLimitLimit,
              rateLimitRemaining: diagnostics.rateLimitRemaining,
              rateLimitReset: diagnostics.rateLimitReset,
              limitSource: diagnostics.limitSource,
              errorCategory: diagnostics.errorCategory,
              ok: false,
            },
            "error",
          );

          const retryDelayMs = getRetryDelayMs(
            error.category,
            diagnostics,
            attempt,
            currentNow,
            random,
          );

          if (retryDelayMs !== null) {
            if (currentNow + retryDelayMs < deadlineAt) {
              await sleep(retryDelayMs);
              continue;
            }
            throw error;
          }

          const shouldFallback =
            hasNextFallback &&
            (error.category === "model_unavailable" ||
              error.category === "upstream_5xx") &&
            currentNow < deadlineAt;

          if (shouldFallback) {
            break;
          }

          throw error;
        }

        const attemptEndedAt = now();
        const attemptDurationMs = Math.max(0, attemptEndedAt - attemptStartedAt);

        const validated = parseAndValidateOpenRouterContent(content, {
          provider: this.name,
          model: activeModel,
          attempt: attempt + 1,
          durationMs: attemptDurationMs,
        });

        let finalData = validated.data;
        let finalDurationMs = attemptDurationMs;

        if (!aiResultIsEnglish(finalData)) {
          const retryStartedAt = now();
          const remainingBeforeRetryMs = deadlineAt - retryStartedAt;
          if (remainingBeforeRetryMs <= 0) {
            throw new AiProviderError(
              "OpenRouter request timed out. Retry analysis.",
              {
                category: "timeout",
                retryable: true,
                model: activeModel,
                httpStatus: null,
              },
            );
          }

          const retryRequestTimeoutMs = Math.min(
            OPENROUTER_REQUEST_TIMEOUT_MS,
            remainingBeforeRetryMs,
          );
          const retryRequestOptions =
            retryRequestTimeoutMs < OPENROUTER_REQUEST_TIMEOUT_MS
              ? { timeout: retryRequestTimeoutMs }
              : undefined;

          let retryContent: string | null | undefined;
          try {
            const retryResponse = await client.chat.completions.create(
              {
                model: activeModel,
                temperature: 0.2,
                // Structured output or JSON mode per model capability; final output is still Zod-validated.
                response_format: responseFormat,
                messages: [
                  { role: "system", content: ANALYSIS_SYSTEM_PROMPT },
                  { role: "user", content: userPrompt },
                  { role: "assistant", content: validated.content },
                  { role: "user", content: NON_ENGLISH_RETRY_PROMPT },
                ],
              },
              retryRequestOptions,
            );

            const retryInBandError = extractInBandOpenRouterError(retryResponse);
            if (retryInBandError) {
              throw retryInBandError;
            }

            retryContent = retryResponse.choices?.[0]?.message?.content;
          } catch (err) {
            const currentNow = now();
            const retryDurationMs = Math.max(0, currentNow - retryStartedAt);
            const { error, diagnostics } = classifyOpenRouterError(
              err,
              currentNow,
              activeModel,
            );

            logAnalysis(
              "ai_request_failed",
              {
                headSha: context.commit.headSha,
                provider: this.name,
                model: activeModel,
                attempt: attempt + 1,
                attempts: attempt + 1,
                retryAttempted: true,
                category: error.category,
                durationMs: retryDurationMs,
                httpStatus: diagnostics.httpStatus,
                requestId: diagnostics.requestId,
                providerErrorCode: diagnostics.providerErrorCode,
                upstreamProvider: diagnostics.upstreamProvider,
                errorMessage: diagnostics.errorMessage,
                retryAfter: diagnostics.retryAfter,
                rateLimitLimit: diagnostics.rateLimitLimit,
                rateLimitRemaining: diagnostics.rateLimitRemaining,
                rateLimitReset: diagnostics.rateLimitReset,
                limitSource: diagnostics.limitSource,
                errorCategory: diagnostics.errorCategory,
                ok: false,
              },
              "error",
            );

            throw error;
          }

          const retryEndedAt = now();
          finalDurationMs = Math.max(0, retryEndedAt - retryStartedAt);

          const retryValidated = parseAndValidateOpenRouterContent(
            retryContent,
            {
              provider: this.name,
              model: activeModel,
              attempt: attempt + 1,
              durationMs: finalDurationMs,
            },
          );

          if (!aiResultIsEnglish(retryValidated.data)) {
            const nonEnglishErr = new AiProviderError(
              "AI response was not in English",
              {
                category: "non_english",
                retryable: false,
                model: activeModel,
                httpStatus: 200,
              },
            );
            logAnalysis(
              "ai_request_failed",
              {
                provider: this.name,
                model: activeModel,
                attempt: attempt + 1,
                category: nonEnglishErr.category,
                httpStatus: 200,
                durationMs: finalDurationMs,
              },
              "error",
            );
            throw nonEnglishErr;
          }

          finalData = retryValidated.data;
        }

        logAnalysis(
          "ai_request_completed",
          {
            provider: this.name,
            model: activeModel,
            attempt: attempt + 1,
            category: null,
            httpStatus: 200,
            durationMs: finalDurationMs,
          },
          "info",
        );

        return {
          summary: finalData.summary,
          overallStatus: finalData.overallStatus,
          findings: finalData.findings.map((f) => ({
            ...f,
            confidence: f.confidence,
          })),
          provider: this.name,
          model: activeModel,
        };
      }
    }

    throw (
      lastError ??
      new AiProviderError("OpenRouter analysis failed", {
        category: "invalid_response",
        retryable: false,
        model: primaryModel,
        httpStatus: null,
      })
    );
  }
}

function parseAndValidateOpenRouterContent(
  content: string | null | undefined,
  meta: {
    provider: string;
    model: string;
    attempt: number;
    durationMs: number;
  },
) {
  if (!content?.trim()) {
    const emptyErr = new AiProviderError("OpenRouter returned empty content", {
      category: "invalid_response",
      retryable: false,
      model: meta.model,
      httpStatus: 200,
    });
    logAnalysis(
      "ai_request_failed",
      {
        provider: meta.provider,
        model: meta.model,
        attempt: meta.attempt,
        category: emptyErr.category,
        httpStatus: 200,
        durationMs: meta.durationMs,
      },
      "error",
    );
    throw emptyErr;
  }

  // Reasoning models may wrap JSON; strip fences if present. Never surface reasoning.
  let json: unknown;
  try {
    json = JSON.parse(stripCodeFences(content)) as unknown;
  } catch {
    const nonJsonErr = new AiProviderError(
      "OpenRouter returned non-JSON content",
      {
        category: "invalid_response",
        retryable: false,
        model: meta.model,
        httpStatus: 200,
      },
    );
    logAnalysis(
      "ai_request_failed",
      {
        provider: meta.provider,
        model: meta.model,
        attempt: meta.attempt,
        category: nonJsonErr.category,
        httpStatus: 200,
        durationMs: meta.durationMs,
      },
      "error",
    );
    throw nonJsonErr;
  }

  const parsed = aiAnalysisResponseSchema.safeParse(
    normalizeAiAnalysisPayload(json),
  );
  if (!parsed.success) {
    const schemaErr = new AiProviderError(
      `AI response failed validation: ${parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
        .join("; ")}`,
      {
        category: "schema_mismatch",
        retryable: false,
        model: meta.model,
        httpStatus: 200,
      },
    );
    logAnalysis(
      "ai_request_failed",
      {
        provider: meta.provider,
        model: meta.model,
        attempt: meta.attempt,
        category: schemaErr.category,
        httpStatus: 200,
        durationMs: meta.durationMs,
      },
      "error",
    );
    throw schemaErr;
  }

  return { content, data: parsed.data };
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced?.[1]?.trim() ?? trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * OpenRouter occasionally returns `{ error: { code, message, metadata } }`
 * with HTTP 200 and no `choices` array. Convert to `OpenAI.APIError` so
 * structured extraction and classification handle it uniformly.
 */
function extractInBandOpenRouterError(response: unknown): Error | null {
  if (!isRecord(response)) return null;
  if (Array.isArray(response.choices)) return null;
  if (!isRecord(response.error)) return null;

  const rawCode = response.error.code;
  const numericStatus =
    typeof rawCode === "number" && rawCode >= 400 && rawCode <= 599
      ? rawCode
      : 502;
  return OpenAI.APIError.generate(
    numericStatus,
    { error: response.error },
    typeof response.error.message === "string"
      ? response.error.message
      : "OpenRouter returned an error payload",
    new Headers(),
  );
}

/**
 * Redacts credentials, bearer/basic auth strings, API key prefixes, JWTs, and
 * any active `OPENROUTER_API_KEY` value from a single diagnostic string.
 */
export function sanitizeOpenRouterDiagnosticText(
  value: unknown,
  maxLength = 240,
): string | null {
  if (value === null || value === undefined) return null;
  const raw =
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : null;
  if (raw === null) return null;

  let text = raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return null;

  const configuredKey = process.env.OPENROUTER_API_KEY?.trim();
  if (configuredKey && configuredKey.length >= 6) {
    text = text.split(configuredKey).join("[REDACTED]");
  }

  text = text
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(
      /["']?(authorization)["']?\s*[:=]\s*(?:(?:bearer|basic)\s+\[REDACTED\]|\[REDACTED\]|"[^"]*"|'[^']*'|[^,;}"'\]]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /([?&])(key|api[_-]?key|token|access[_-]?token|secret)=([^&\s,;}"'\]]+)/gi,
      "$1$2=[REDACTED]",
    )
    .replace(
      /["']?(api[_-]?key|x-api-key|openrouter[_-]?api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|client[_-]?secret|secret[_-]?key|secret|password|credential)s?["']?\s*[:=]\s*(?:\[REDACTED\]|"[^"]*"|'[^']*'|[^\s&;}"'\],]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /["']?(token)["']?\s*[:=]\s*(?:\[REDACTED\]|"[^"]*"|'[^']*'|[^\s&;}"'\],]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /\b(?:sk-or-v1-[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})\b/g,
      "[REDACTED]",
    );

  if (text.length > maxLength) {
    return `${text.slice(0, maxLength)}…`;
  }
  return text;
}

interface HeaderBagLike {
  get(name: string): string | null | undefined;
}

function hasHeaderGetter(value: unknown): value is HeaderBagLike {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as HeaderBagLike).get === "function"
  );
}

function readAllowlistedHeader(
  httpHeaders: unknown,
  metadataHeaders: Record<string, unknown> | null,
  headerName: string,
): string | null {
  const targetLower = headerName.toLowerCase();

  if (hasHeaderGetter(httpHeaders)) {
    const direct = httpHeaders.get(headerName) ?? httpHeaders.get(targetLower);
    const sanitized = sanitizeOpenRouterDiagnosticText(direct, 120);
    if (sanitized) return sanitized;
  } else if (isRecord(httpHeaders)) {
    for (const [k, v] of Object.entries(httpHeaders)) {
      if (k.toLowerCase() === targetLower) {
        const sanitized = sanitizeOpenRouterDiagnosticText(v, 120);
        if (sanitized) return sanitized;
      }
    }
  }

  if (metadataHeaders) {
    for (const [k, v] of Object.entries(metadataHeaders)) {
      if (k.toLowerCase() === targetLower) {
        const sanitized = sanitizeOpenRouterDiagnosticText(v, 120);
        if (sanitized) return sanitized;
      }
    }
  }

  return null;
}

const SAFE_ERROR_CODE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * Extracts only a short symbolic error code/status identifier from `metadata.raw`
 * if present, without ever logging or returning the raw body text itself.
 */
function extractSafeRawErrorCode(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 8_192) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    const inner = isRecord(parsed.error) ? parsed.error : parsed;
    const candidates = [inner.status, inner.code, inner.type];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && SAFE_ERROR_CODE_TOKEN.test(candidate)) {
        return candidate;
      }
      if (typeof candidate === "number" && Number.isFinite(candidate)) {
        return String(candidate);
      }
    }
  } catch {
    /* ignore non-JSON upstream raw payloads */
  }
  return null;
}

export function parseRetryAfterMs(
  retryAfter: string | null,
  nowMs: number,
): number | null {
  if (!retryAfter) return null;
  const trimmed = retryAfter.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.ceil(seconds * 1000);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, Math.ceil(parsedDate - nowMs));
  }

  return null;
}

function parseRateLimitResetDeltaMs(
  rateLimitReset: string | null,
  nowMs: number,
): number | null {
  if (!rateLimitReset) return null;
  const trimmed = rateLimitReset.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;

  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return null;

  // OpenRouter uses Unix epoch ms (13 digits); standard headers sometimes use epoch seconds (10 digits).
  const resetEpochMs =
    num > 1e12 ? num : num > 1e9 ? num * 1000 : null;
  if (resetEpochMs === null) return null;

  return Math.max(0, Math.ceil(resetEpochMs - nowMs));
}

function getBoundedRetryDelayMs(
  diagnostics: OpenRouterErrorDiagnostics,
  attempt: number,
  nowMs: number,
): number | null {
  if (attempt >= MAX_OPENROUTER_RATE_LIMIT_RETRIES) return null;
  if (diagnostics.httpStatus !== 429) return null;
  if (
    diagnostics.limitSource === "daily_quota" ||
    diagnostics.errorCategory === "daily_quota"
  ) {
    return null;
  }

  const retryAfterMs = parseRetryAfterMs(diagnostics.retryAfter, nowMs);
  if (
    retryAfterMs === null ||
    retryAfterMs <= 0 ||
    retryAfterMs > MAX_OPENROUTER_RETRY_AFTER_MS
  ) {
    return null;
  }

  const resetDeltaMs = parseRateLimitResetDeltaMs(
    diagnostics.rateLimitReset,
    nowMs,
  );
  if (resetDeltaMs !== null && resetDeltaMs > MAX_OPENROUTER_RETRY_AFTER_MS) {
    return null;
  }

  return retryAfterMs;
}

function getRetryDelayMs(
  category: AiProviderErrorCategory,
  diagnostics: OpenRouterErrorDiagnostics,
  attempt: number,
  nowMs: number,
  random: () => number,
): number | null {
  if (category === "rate_limited") {
    return getBoundedRetryDelayMs(diagnostics, attempt, nowMs);
  }

  if (category !== "timeout" && category !== "upstream_5xx") {
    return null;
  }

  if (attempt >= MAX_OPENROUTER_RETRIES) {
    return null;
  }

  const retryAfterMs = parseRetryAfterMs(diagnostics.retryAfter, nowMs);
  if (
    retryAfterMs !== null &&
    retryAfterMs > 0 &&
    retryAfterMs <= MAX_OPENROUTER_RETRY_AFTER_MS
  ) {
    return retryAfterMs;
  }

  const baseDelayMs = Math.min(8_000, 1_000 * 2 ** attempt);
  const jitterMs = Math.floor(Math.max(0, Math.min(0.999999, random())) * 251);
  return baseDelayMs + jitterMs;
}

function classifyRateLimitSource(input: {
  upstreamProvider: string | null;
  metadataLimitSource: string | null;
  hasMetadataRaw: boolean;
  rateLimitLimit: string | null;
  rateLimitRemaining: string | null;
  rateLimitReset: string | null;
  errorMessage: string | null;
  nowMs: number;
}): OpenRouterRateLimitSource {
  const msg = input.errorMessage ?? "";
  const resetDeltaMs = parseRateLimitResetDeltaMs(
    input.rateLimitReset,
    input.nowMs,
  );
  const metaSource = input.metadataLimitSource?.toLowerCase() ?? null;

  // 1. OpenRouter daily free-tier quota exhaustion
  if (/free-models-per-day/i.test(msg)) {
    return "daily_quota";
  }
  if (
    input.upstreamProvider === null &&
    (/\bper[- ]day\b|\bdaily\b.*\b(?:quota|limit)\b|\b(?:quota|limit)\b.*\bdaily\b/i.test(
      msg,
    ) ||
      (input.rateLimitRemaining === "0" &&
        resetDeltaMs !== null &&
        resetDeltaMs > DAILY_QUOTA_MIN_RESET_MS))
  ) {
    return "daily_quota";
  }

  // 2. Upstream model host throttling / congestion
  if (
    input.upstreamProvider !== null ||
    metaSource === "provider" ||
    metaSource === "upstream" ||
    input.hasMetadataRaw ||
    /temporarily rate-limited upstream|provider returned error/i.test(msg)
  ) {
    return "upstream_provider";
  }

  // 3. OpenRouter platform / gateway rate limit (e.g. 20 req/min free-tier cap)
  if (
    metaSource === "openrouter" ||
    metaSource === "gateway" ||
    metaSource === "account" ||
    metaSource === "key" ||
    input.rateLimitLimit !== null ||
    input.rateLimitRemaining !== null ||
    input.rateLimitReset !== null ||
    /free-models-per-min|\bper[- ]min(?:ute)?\b|requests per minute/i.test(msg)
  ) {
    return "gateway_rate_limit";
  }

  return "unknown";
}

export function extractOpenRouterErrorDiagnostics(
  err: unknown,
  nowMs = Date.now(),
): OpenRouterErrorDiagnostics {
  const errRecord = isRecord(err) ? err : null;
  const httpStatus =
    typeof errRecord?.status === "number" ? errRecord.status : null;

  const rawErrorProp = errRecord?.error;
  const errorObj = isRecord(rawErrorProp)
    ? isRecord(rawErrorProp.error)
      ? rawErrorProp.error
      : rawErrorProp
    : null;

  const metadata = isRecord(errorObj?.metadata) ? errorObj.metadata : null;
  const metadataHeaders = isRecord(metadata?.headers) ? metadata.headers : null;
  const httpHeaders = errRecord?.headers;

  const requestId =
    sanitizeOpenRouterDiagnosticText(errRecord?.requestID, 120) ??
    readAllowlistedHeader(httpHeaders, metadataHeaders, "x-request-id");

  const topLevelCode = errRecord?.code ?? errorObj?.code;
  const upstreamCode =
    metadata?.provider_code ??
    metadata?.code ??
    extractSafeRawErrorCode(metadata?.raw);
  const rawCode =
    topLevelCode !== null &&
    topLevelCode !== undefined &&
    String(topLevelCode) !== String(httpStatus)
      ? topLevelCode
      : (upstreamCode && String(upstreamCode) !== String(httpStatus)
          ? upstreamCode
          : (topLevelCode ?? upstreamCode));
  const providerErrorCode = sanitizeOpenRouterDiagnosticText(rawCode, 64);

  const upstreamProvider = sanitizeOpenRouterDiagnosticText(
    metadata?.provider_name ?? metadata?.upstream_provider,
    80,
  );

  const rawMessage =
    typeof errorObj?.message === "string"
      ? errorObj.message
      : err instanceof Error
        ? err.message
        : null;
  const errorMessage = sanitizeOpenRouterDiagnosticText(rawMessage, 240);

  const retryAfter = readAllowlistedHeader(
    httpHeaders,
    metadataHeaders,
    "retry-after",
  );
  const rateLimitLimit = readAllowlistedHeader(
    httpHeaders,
    metadataHeaders,
    "x-ratelimit-limit",
  );
  const rateLimitRemaining = readAllowlistedHeader(
    httpHeaders,
    metadataHeaders,
    "x-ratelimit-remaining",
  );
  const rateLimitReset = readAllowlistedHeader(
    httpHeaders,
    metadataHeaders,
    "x-ratelimit-reset",
  );

  const numericProviderCode =
    typeof errorObj?.code === "number" ? errorObj.code : null;
  const effectiveStatus = httpStatus ?? numericProviderCode;

  const errCause =
    err instanceof Error
      ? (err as Error & { cause?: unknown }).cause
      : undefined;
  const causeMessage =
    errCause instanceof Error
      ? sanitizeOpenRouterDiagnosticText(errCause.message, 240)
      : null;

  const isTimeout =
    err instanceof OpenAI.APIConnectionTimeoutError ||
    err instanceof OpenAI.APIUserAbortError ||
    errCause instanceof OpenAI.APIConnectionTimeoutError ||
    errCause instanceof OpenAI.APIUserAbortError ||
    effectiveStatus === 408 ||
    (effectiveStatus === null &&
      (/timeout|timed out|etimedout|aborted/i.test(errorMessage ?? "") ||
        /timeout|timed out|etimedout|aborted/i.test(causeMessage ?? "")));

  if (isTimeout) {
    return {
      httpStatus,
      requestId,
      providerErrorCode,
      upstreamProvider,
      errorMessage,
      retryAfter,
      rateLimitLimit,
      rateLimitRemaining,
      rateLimitReset,
      limitSource: null,
      errorCategory: "timeout",
    };
  }

  if (
    effectiveStatus === 429 ||
    err instanceof OpenAI.RateLimitError ||
    (effectiveStatus === null &&
      /rate limit|too many requests/i.test(errorMessage ?? ""))
  ) {
    const limitSource = classifyRateLimitSource({
      upstreamProvider,
      metadataLimitSource:
        typeof metadata?.limit_source === "string"
          ? metadata.limit_source
          : null,
      hasMetadataRaw:
        metadata?.raw !== undefined && metadata?.raw !== null && metadata?.raw !== "",
      rateLimitLimit,
      rateLimitRemaining,
      rateLimitReset,
      errorMessage,
      nowMs,
    });

    return {
      httpStatus,
      requestId,
      providerErrorCode,
      upstreamProvider,
      errorMessage,
      retryAfter,
      rateLimitLimit,
      rateLimitRemaining,
      rateLimitReset,
      limitSource,
      errorCategory: limitSource === "daily_quota" ? "daily_quota" : "rate_limit",
    };
  }

  if (
    effectiveStatus === 401 ||
    effectiveStatus === 403 ||
    err instanceof OpenAI.AuthenticationError ||
    err instanceof OpenAI.PermissionDeniedError ||
    (effectiveStatus === null &&
      /api key|unauthorized|invalid.*key|authentication/i.test(
        errorMessage ?? "",
      ))
  ) {
    return {
      httpStatus,
      requestId,
      providerErrorCode,
      upstreamProvider,
      errorMessage,
      retryAfter,
      rateLimitLimit,
      rateLimitRemaining,
      rateLimitReset,
      limitSource: null,
      errorCategory: "auth",
    };
  }

  if (
    effectiveStatus === 402 ||
    (effectiveStatus === null &&
      /insufficient.*credits|payment required|billing/i.test(errorMessage ?? ""))
  ) {
    return {
      httpStatus,
      requestId,
      providerErrorCode,
      upstreamProvider,
      errorMessage,
      retryAfter,
      rateLimitLimit,
      rateLimitRemaining,
      rateLimitReset,
      limitSource: null,
      errorCategory: "billing",
    };
  }

  if (
    effectiveStatus === 404 ||
    err instanceof OpenAI.NotFoundError ||
    (effectiveStatus === 503 &&
      /no endpoints|model.*unavailable|not found/i.test(errorMessage ?? "")) ||
    (effectiveStatus === null &&
      /no endpoints|model.*not found|model.*unavailable/i.test(
        errorMessage ?? "",
      ))
  ) {
    return {
      httpStatus,
      requestId,
      providerErrorCode,
      upstreamProvider,
      errorMessage,
      retryAfter,
      rateLimitLimit,
      rateLimitRemaining,
      rateLimitReset,
      limitSource: null,
      errorCategory: "model_unavailable",
    };
  }

  if (effectiveStatus === 400 || effectiveStatus === 422) {
    return {
      httpStatus,
      requestId,
      providerErrorCode,
      upstreamProvider,
      errorMessage,
      retryAfter,
      rateLimitLimit,
      rateLimitRemaining,
      rateLimitReset,
      limitSource: null,
      errorCategory: "bad_request",
    };
  }

  if (effectiveStatus !== null && effectiveStatus >= 500) {
    return {
      httpStatus,
      requestId,
      providerErrorCode,
      upstreamProvider,
      errorMessage,
      retryAfter,
      rateLimitLimit,
      rateLimitRemaining,
      rateLimitReset,
      limitSource: null,
      errorCategory: "upstream_error",
    };
  }

  return {
    httpStatus,
    requestId,
    providerErrorCode,
    upstreamProvider,
    errorMessage,
    retryAfter,
    rateLimitLimit,
    rateLimitRemaining,
    rateLimitReset,
    limitSource: null,
    errorCategory: "unknown",
  };
}

function formatWaitHintSeconds(
  diagnostics: OpenRouterErrorDiagnostics,
  nowMs: number,
): number | null {
  const retryMs = parseRetryAfterMs(diagnostics.retryAfter, nowMs);
  if (retryMs !== null && retryMs > 0 && retryMs <= 3_600_000) {
    return Math.max(1, Math.ceil(retryMs / 1000));
  }
  const resetMs = parseRateLimitResetDeltaMs(diagnostics.rateLimitReset, nowMs);
  if (resetMs !== null && resetMs > 0 && resetMs <= 3_600_000) {
    return Math.max(1, Math.ceil(resetMs / 1000));
  }
  return null;
}

export function classifyOpenRouterError(
  err: unknown,
  nowMs = Date.now(),
  model = "",
): {
  error: OpenRouterProviderError;
  diagnostics: OpenRouterErrorDiagnostics;
} {
  const diagnostics = extractOpenRouterErrorDiagnostics(err, nowMs);
  const meta = {
    httpStatus: diagnostics.httpStatus,
    errorCategory: diagnostics.errorCategory,
    limitSource: diagnostics.limitSource,
    model,
  };

  switch (diagnostics.errorCategory) {
    case "auth":
      return {
        diagnostics,
        error: new OpenRouterProviderError(
          "OpenRouter rejected the API key. Check OPENROUTER_API_KEY.",
          meta,
        ),
      };

    case "daily_quota":
      return {
        diagnostics,
        error: new OpenRouterProviderError(
          "OpenRouter daily free-tier quota exceeded. Retry after the daily quota resets or check your OpenRouter account limits.",
          meta,
        ),
      };

    case "rate_limit": {
      const waitSec = formatWaitHintSeconds(diagnostics, nowMs);
      if (diagnostics.limitSource === "upstream_provider") {
        return {
          diagnostics,
          error: new OpenRouterProviderError(
            waitSec !== null
              ? `OpenRouter upstream provider is rate-limited for the selected model. Retry in ~${waitSec}s or check OPENROUTER_MODEL.`
              : "OpenRouter upstream provider is rate-limited for the selected model. Retry shortly or check OPENROUTER_MODEL.",
            meta,
          ),
        };
      }

      if (diagnostics.limitSource === "gateway_rate_limit") {
        return {
          diagnostics,
          error: new OpenRouterProviderError(
            waitSec !== null
              ? `OpenRouter rate limit exceeded (gateway limit). Retry in ~${waitSec}s.`
              : "OpenRouter rate limit exceeded (gateway limit). Wait briefly and retry analysis.",
            meta,
          ),
        };
      }

      return {
        diagnostics,
        error: new OpenRouterProviderError(
          waitSec !== null
            ? `OpenRouter rate limit exceeded. Retry in ~${waitSec}s.`
            : "OpenRouter rate limit exceeded. Wait and retry analysis.",
          meta,
        ),
      };
    }

    case "model_unavailable":
      return {
        diagnostics,
        error: new OpenRouterProviderError(
          "OpenRouter free model is unavailable. Retry later or check OPENROUTER_MODEL.",
          meta,
        ),
      };

    case "timeout":
      return {
        diagnostics,
        error: new OpenRouterProviderError(
          "OpenRouter request timed out. Retry analysis.",
          meta,
        ),
      };

    case "billing":
      return {
        diagnostics,
        error: new OpenRouterProviderError(
          "OpenRouter billing/credits issue. This project requires free-tier models only.",
          meta,
        ),
      };

    case "bad_request":
      return {
        diagnostics,
        error: new OpenRouterProviderError(
          "OpenRouter rejected the analysis request parameters. Check OPENROUTER_MODEL compatibility.",
          meta,
        ),
      };

    case "upstream_error":
      return {
        diagnostics,
        error: new OpenRouterProviderError(
          "OpenRouter service or upstream model provider returned a temporary error. Retry analysis.",
          meta,
        ),
      };

    case "unknown":
    default: {
      const safeDetail =
        diagnostics.errorMessage ?? "OpenRouter request failed";
      return {
        diagnostics,
        error: new OpenRouterProviderError(
          `OpenRouter analysis failed: ${safeDetail.slice(0, 200)}`,
          meta,
        ),
      };
    }
  }
}

export function normalizeOpenRouterError(
  err: unknown,
  nowMs = Date.now(),
  model = "",
): OpenRouterProviderError {
  return classifyOpenRouterError(err, nowMs, model).error;
}
