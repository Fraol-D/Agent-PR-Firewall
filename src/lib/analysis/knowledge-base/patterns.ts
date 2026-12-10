/**
 * Pure failure knowledge base pattern helpers (no I/O).
 * Semantics match supabase/migrations/009_knowledge_base.sql.
 */

import { createHash } from "node:crypto";

const MAX_GLOB_LENGTH = 500;

/**
 * Derive a normalized path glob for a changed file path.
 * - Normalizes backslashes to '/', strips leading './' and '/'.
 * - Root file ('package.json') -> exact file ('package.json').
 * - Migration-like .sql files under a migrations folder -> '<dir>/*.sql'.
 * - Other nested files ('src/app/api/x/route.ts') -> '<dir>/**'.
 * - Capped at 500 characters.
 */
export function deriveFailureGlob(path: string): string {
  const normalized = path
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/\/+$/, "");

  if (!normalized) {
    return "**";
  }

  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash === -1) {
    return normalized.slice(0, MAX_GLOB_LENGTH);
  }

  const dir = normalized.slice(0, lastSlash);
  const fileName = normalized.slice(lastSlash + 1);
  const isSqlUnderMigrations =
    /\.sql$/i.test(fileName) &&
    dir.split("/").some((segment) => segment.toLowerCase() === "migrations");

  const suffix = isSqlUnderMigrations ? "/*.sql" : "/**";
  const candidate = `${dir}${suffix}`;
  if (candidate.length <= MAX_GLOB_LENGTH) {
    return candidate;
  }

  const maxDirLen = MAX_GLOB_LENGTH - suffix.length;
  const trimmedDir = dir.slice(0, maxDirLen).replace(/\/+$/, "");
  if (!trimmedDir) {
    return normalized.slice(0, MAX_GLOB_LENGTH);
  }
  return `${trimmedDir}${suffix}`;
}

/**
 * Compute a stable SHA-256 hex signature for a normalized failure pattern.
 */
export function buildPatternKey(input: {
  pathGlob: string;
  fileCategory: string;
  findingCategory: string;
}): string {
  const canonical =
    `${input.pathGlob.trim()}|${input.fileCategory.trim()}|${input.findingCategory.trim()}`.toLowerCase();
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Convert a path glob to an anchored RegExp with the exact semantics of
 * SQL public.kb_glob_to_regex(p_glob). Used only for tests and local filtering.
 */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^$(){}|[\]\\]/g, "\\$&");
  const pattern = escaped
    .replaceAll("**/", "\u0001")
    .replaceAll("**", "\u0002")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", "[^/]")
    .replaceAll("\u0001", "(.*/)?")
    .replaceAll("\u0002", ".*");
  return new RegExp(`^${pattern}$`);
}

/**
 * Laplace-smoothed likelihood score rounded to 3 decimals:
 * round((confirmed + 1) / (confirmed + falsePositive + 2), 3).
 */
export function summarizeLikelihood(
  confirmed: number,
  falsePositive: number,
): number {
  const safeConfirmed = Math.max(0, confirmed);
  const safeFalsePositive = Math.max(0, falsePositive);
  return (
    Math.round(
      ((safeConfirmed + 1) / (safeConfirmed + safeFalsePositive + 2)) * 1000,
    ) / 1000
  );
}
