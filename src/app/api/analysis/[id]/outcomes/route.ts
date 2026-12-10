import { NextResponse, type NextRequest } from "next/server";

import { getAuthUser } from "@/lib/auth/session";
import { isAdminClientConfigured } from "@/lib/supabase/admin";
import {
  listFindingOutcomes,
  recordFindingOutcome,
  type FindingOutcome,
} from "@/services/knowledge-base";

const ALLOWED_OUTCOMES = new Set<FindingOutcome>([
  "confirmed_issue",
  "false_positive",
  "overridden",
  "accepted",
]);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_REASON_LENGTH = 1000;

function mapOutcomeErrorStatus(code: string | undefined): number {
  return code === "unauthorized"
    ? 403
    : code === "not_found"
      ? 404
      : code === "not_ready" || code === "invalid"
        ? 409
        : code === "kb_unavailable"
          ? 503
          : 500;
}

/**
 * GET /api/analysis/:id/outcomes
 * Returns the current reviewer's finding outcome labels for this analysis.
 */
export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const user = await getAuthUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!isAdminClientConfigured()) {
    return NextResponse.json(
      { error: "Server database admin client is not configured" },
      { status: 503 },
    );
  }

  const { id } = await context.params;
  const result = await listFindingOutcomes(user.id, id);

  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, code: result.code },
      { status: mapOutcomeErrorStatus(result.code) },
    );
  }

  return NextResponse.json({ outcomes: result.data });
}

/**
 * POST /api/analysis/:id/outcomes
 * Body: { findingId: string | null, outcome: FindingOutcome, reason?: string }
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const user = await getAuthUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!isAdminClientConfigured()) {
    return NextResponse.json(
      { error: "Server database admin client is not configured" },
      { status: 503 },
    );
  }

  const { id } = await context.params;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const body = rawBody as Record<string, unknown>;
  const findingId = body.findingId;
  if (
    findingId !== null &&
    (typeof findingId !== "string" || !UUID_REGEX.test(findingId))
  ) {
    return NextResponse.json(
      { error: "findingId must be a valid UUID or null" },
      { status: 400 },
    );
  }

  const outcome = body.outcome;
  if (
    typeof outcome !== "string" ||
    !ALLOWED_OUTCOMES.has(outcome as FindingOutcome)
  ) {
    return NextResponse.json(
      {
        error:
          "outcome must be confirmed_issue, false_positive, overridden, or accepted",
      },
      { status: 400 },
    );
  }

  const rawReason = body.reason;
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== "string" || rawReason.length > MAX_REASON_LENGTH) {
      return NextResponse.json(
        {
          error: `reason must be a string of at most ${MAX_REASON_LENGTH} characters`,
        },
        { status: 400 },
      );
    }
  }

  const result = await recordFindingOutcome({
    userId: user.id,
    analysisId: id,
    findingId,
    outcome: outcome as FindingOutcome,
    reason: typeof rawReason === "string" ? rawReason : null,
  });

  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, code: result.code },
      { status: mapOutcomeErrorStatus(result.code) },
    );
  }

  return NextResponse.json({
    ok: true,
    outcomeId: result.data.outcomeId,
    patternIds: result.data.patternIds,
  });
}
