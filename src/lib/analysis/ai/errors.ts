export type AiProviderErrorCategory =
  | "rate_limited"
  | "quota_exhausted"
  | "model_unavailable"
  | "timeout"
  | "invalid_response"
  | "schema_mismatch"
  | "non_english"
  | "upstream_5xx"
  | "auth"
  | "bad_request";

export type OpenRouterLegacyErrorCategory =
  | "auth"
  | "rate_limit"
  | "daily_quota"
  | "model_unavailable"
  | "billing"
  | "timeout"
  | "bad_request"
  | "upstream_error"
  | "unknown";

export interface AiProviderErrorOptions {
  category: AiProviderErrorCategory;
  retryable: boolean;
  model: string;
  httpStatus?: number | null;
  cause?: unknown;
}

export class AiProviderError extends Error {
  readonly category: AiProviderErrorCategory;
  readonly retryable: boolean;
  readonly model: string;
  readonly httpStatus: number | null;

  constructor(message: string, options: AiProviderErrorOptions) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "AiProviderError";
    this.category = options.category;
    this.retryable = options.retryable;
    this.model = options.model;
    this.httpStatus = options.httpStatus ?? null;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isRetryableAiErrorCategory(
  category: AiProviderErrorCategory,
): boolean {
  return (
    category === "rate_limited" ||
    category === "timeout" ||
    category === "upstream_5xx"
  );
}

export function mapOpenRouterErrorCategory(
  category: OpenRouterLegacyErrorCategory,
): AiProviderErrorCategory {
  switch (category) {
    case "rate_limit":
      return "rate_limited";
    case "daily_quota":
    case "billing":
      return "quota_exhausted";
    case "model_unavailable":
      return "model_unavailable";
    case "timeout":
      return "timeout";
    case "upstream_error":
      return "upstream_5xx";
    case "auth":
      return "auth";
    case "bad_request":
      return "bad_request";
    case "unknown":
    default:
      return "invalid_response";
  }
}
